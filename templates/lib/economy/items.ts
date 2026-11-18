// What members own: `/coins items`, and request items (an item that asks staff for something: a shout-out, a custom
// emoji). Using one posts in the request channel with a Done button, or, with REQUEST_TICKET_TYPE set and the tickets
// template in the bot, opens a ticket (tickets' bus events: economy never imports tickets).
import type { InteractionEvent, LayoutMessage } from "camel-bots";
import { channelMention, privately, timestamp, type PostProblem, type TicketInfo } from "../core/index.ts";
import { logUse } from "./ledger.ts";
import { beside, box, button, buttons, cmd, lines, noPing, roleName, safe, staffOnly, type Here } from "./format.ts";
import { addPending, getItem, inventory, nextIds, shopRoles, type Item, type ShopRole } from "./store.ts";

/**
 * A tickets type for request items (camel-builder adds it to tickets' TICKET_TYPES: `request`, no questions, no AI
 * first answer). null: request items post in the request channel instead.
 */
export const REQUEST_TICKET_TYPE: string | null = null;

/** "@VIP until <t:…:R>, from the shop." */
export const roleLine = (row: ShopRole) => `${roleName(row.role_id, row.role_name)}${row.expires_at ? ` until ${timestamp(row.expires_at)}` : ""}, from the shop.`;

/** `/coins items` (private): collectibles, request items with Use, and roles from the shop. */
export async function itemsCard(h: Here, user: string, notice = ""): Promise<LayoutMessage> {
  const held = (await inventory(h.ctx, h.guild, user)).filter(row => row.qty > 0 && !row.role_id);
  const roles = await shopRoles(h.ctx, h.guild, user);
  if (!held.length && !roles.length) return box([lines(notice, `You have no items yet. See what's in ${cmd(h, "shop")}.`)]);
  const count = (qty: number) => (qty > 1 ? ` ×${qty}` : "");
  const requests = held.filter(row => row.tell_staff);
  return box([
    lines("## Your items", notice, ...held.filter(row => !row.tell_staff).map(row => safe(row.name) + count(row.qty))),
    ...requests.slice(0, 10).map(row => beside(`**${safe(row.name)}**${count(row.qty)}`, button(`use:${row.item_id}`, "Use", "primary"))),
    roles.map(roleLine).join("\n"),
    requests.length > 0 && "-# Request items ask staff for something. Press Use when you want it.",
  ]);
}

/** Use: the same private message asks first. */
export async function useClick(h: Here, user: string, itemId: number): Promise<LayoutMessage> {
  const row = (await inventory(h.ctx, h.guild, user)).find(found => found.item_id === itemId && found.qty > 0 && found.tell_staff);
  if (!row) return itemsCard(h, user, "You don't have that item any more.");
  const id = await addPending(h.ctx, h.guild, user, "use", { item: itemId });
  return box([`Use ${safe(row.name)}? Staff will be told, and it's used up.`, buttons(button(`ok:${id}`, "Use it", "primary"), button(`no:${id}`, "Back"))]);
}

/**
 * What using an item did: used, with the ticket's channel when it opened one; or why not (they don't hold it, tickets
 * said no in its own words, or staff couldn't be told: `problem` is core.post's, or no_channel when none is set).
 */
export type Used = { ok: true; item: Item; ticket: string | null } | { ok: false; why: "none" } | { ok: false; why: "untold"; problem: PostProblem }
  | { ok: false; why: "refused"; text: string };

/**
 * Use one of `user`'s request items: staff are told first (a post with Done, or a ticket); only then is it used up.
 * The card's Use it and the page's Use both go through this.
 */
export async function useItem(h: Here, user: { id: string; name: string }, itemId: number): Promise<Used> {
  const item = await getItem(h.ctx, h.guild, itemId);
  const row = (await inventory(h.ctx, h.guild, user.id)).find(found => found.item_id === itemId && found.qty > 0);
  if (!item || !row) return { ok: false, why: "none" };
  const id = await nextIds(h.ctx, h.guild, "request");
  const [answer] = REQUEST_TICKET_TYPE
    ? await h.core.emit("tickets:open", {
      guild: h.guild, user: { id: user.id, name: user.name }, type: REQUEST_TICKET_TYPE, from: "economy", ref: `request:${id}`, heading: "From the shop",
      answers: [{ label: "Item", value: item.name }], lines: item.description ? [item.description] : [], answer: false,
    })
    : [];
  if (answer && "refused" in answer) return { ok: false, why: "refused", text: answer.refused };
  let where: { channel: string | null; message: string | null; ticket: number | null };
  if (answer) where = { channel: answer.opened.channel, message: null, ticket: answer.opened.number };
  else {
    const channel = h.s.requestChannel ?? h.s.logChannel;
    const posted = channel && await h.core.post({ guild: h.guild, channel, purpose: "requests" },
      { content: `🛎️ **${safe(user.name)}** used **${safe(item.name)}** (request ${id}).`, components: [buttons(button(`req:${id}`, "Done", "success"))] });
    if (!posted || !posted.ok) return { ok: false, why: "untold", problem: posted ? posted.problem : "no_channel" };
    where = { channel, message: posted.id, ticket: null };
  }
  await h.ctx.sql.exec("update economy_inventory set qty = qty - 1 where guild_id = ? and user_id = ? and item_id = ? and qty > 0", h.guild, user.id, itemId);
  await h.ctx.sql.exec("insert into economy_requests (guild_id, id, user_id, item_id, channel, message_id, ticket, at) values (?, ?, ?, ?, ?, ?, ?, ?)", h.guild, id, user.id, itemId, where.channel, where.message, where.ticket, h.now);
  await logUse(h, user.id, itemId);
  return { ok: true, item, ticket: answer ? answer.opened.channel : null };
}

/** Use it: useItem, in the card's words. */
export async function useConfirmed(h: Here, event: InteractionEvent, itemId: number): Promise<LayoutMessage> {
  const used = await useItem(h, event.user, itemId);
  if (!used.ok) {
    if (used.why === "none") return itemsCard(h, event.user.id, "You don't have that item any more.");
    return box([used.why === "refused" ? used.text : "I couldn't tell staff, so your item wasn't used. Try again later."]);
  }
  const reply = used.item.reply && noPing(used.item.reply);
  return box([lines(used.ticket ? `I opened a ticket for it in ${channelMention(used.ticket)}. Staff will get to it there.` : "Staff have been told. They'll get to it soon.", reply)]);
}

/**
 * Mark request `id` done by `staff`: the item's and the member's names for its post, or null when it is gone. Its
 * post's Done and the page's Mark done both go through this (each checks who may first).
 */
export async function markDone(h: Here, staff: string, id: number): Promise<{ item: string | null; who: string | null } | null> {
  const [row] = await h.ctx.sql.query<{ item: string | null; who: string | null }>(
    `update economy_requests set status = 'done', done_by = ?, done_at = ? where guild_id = ? and id = ?
     returning (select name from economy_items i where i.guild_id = economy_requests.guild_id and i.id = item_id) as item,
       (select name from economy_members m where m.guild_id = economy_requests.guild_id and m.user_id = economy_requests.user_id) as who`,
    staff, h.now, h.guild, id);
  return row ?? null;
}

/** A done request's post, as its Done button leaves it. */
export const donePost = (row: { item: string | null; who: string | null }, by: string) =>
  ({ content: `✅ ${safe(row.item ?? "Request")} for ${safe(row.who ?? "a member")}, done by ${safe(by)}.`, components: [] });

/** Done on a request's post: staff. The button is public, so it checks again: staff roles or owner, or the click's Discord permissions. */
export async function requestDone(h: Here, event: InteractionEvent, id: number): Promise<void> {
  if (!(await staffOnly(h, event))) return void (await h.ctx.reply(privately("Only staff can mark requests done.")));
  const row = await markDone(h, event.user.id, id);
  if (!row) return void (await h.ctx.reply(privately("That request is gone.")));
  if (event.message) await h.ctx.discord.edit(event.message.id, donePost(row, event.user.name));
}

/** tickets:closed: a request that opened a ticket is done when its ticket closes. Other tickets aren't economy's. */
export async function ticketClosed(h: Here, ticket: TicketInfo, by: string): Promise<void> {
  const id = ticket.from === "economy" && /^request:(\d+)$/.exec(ticket.ref ?? "")?.[1];
  if (id) await h.ctx.sql.exec("update economy_requests set status = 'done', done_by = ?, done_at = ? where guild_id = ? and id = ? and status = 'open'", by, h.now, h.guild, Number(id));
}
