// What members own: `/coins items`, and request items (an item that asks staff for something: a shout-out, a custom
// emoji). Using one posts in the request channel with a Done button, or, with REQUEST_TICKET_TYPE set and the tickets
// template in the bot, opens a ticket (tickets' bus events: economy never imports tickets).
import type { Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { channelMention, privately, roleMention, timestamp, type TicketInfo } from "../core/index.ts";
import { book, logUse } from "./ledger.ts";
import { beside, box, button, buttons, cmd, noPing, safe } from "./format.ts";
import type { EconomyCore } from "./settings.ts";
import { addPending, getItem, inventory, nextIds, shopRoles, type ShopRole } from "./store.ts";

/**
 * A tickets type for request items (camel-builder adds it to tickets' TICKET_TYPES: `request`, no questions, no AI
 * first answer). null: request items post in the request channel instead.
 */
export const REQUEST_TICKET_TYPE: string | null = null;

/** "@VIP until <t:…:R>, from the shop." */
export const roleLine = (row: ShopRole) => `${roleMention(row.role_id)}${row.expires_at ? ` until ${timestamp(row.expires_at)}` : ""}, from the shop.`;

/** `/coins items` (private): collectibles, request items with Use, and roles from the shop. */
export async function itemsCard(ctx: Ctx, guild: string, user: string, notice = ""): Promise<LayoutMessage> {
  const held = (await inventory(ctx, guild, user)).filter(row => row.qty > 0 && !row.role_id);
  const roles = await shopRoles(ctx, guild, user);
  if (!held.length && !roles.length) return box([[notice, `You have no items yet. See what's in ${cmd("shop")}.`].filter(Boolean).join("\n")]);
  const requests = held.filter(row => row.tell_staff);
  return box([
    ["## Your items", notice, ...held.filter(row => !row.tell_staff).map(row => `${safe(row.name)}${row.qty > 1 ? ` ×${row.qty}` : ""}`)].filter(Boolean).join("\n"),
    ...requests.slice(0, 10).map(row => beside(`**${safe(row.name)}**${row.qty > 1 ? ` ×${row.qty}` : ""}`, button(`use:${row.item_id}`, "Use", "primary"))),
    roles.map(roleLine).join("\n"),
    requests.length ? "-# Request items ask staff for something. Press Use when you want it." : null,
  ]);
}

/** Use: the same private message asks first. */
export async function useClick(ctx: Ctx, guild: string, user: string, itemId: number): Promise<LayoutMessage> {
  const row = (await inventory(ctx, guild, user)).find(found => found.item_id === itemId && found.qty > 0 && found.tell_staff);
  if (!row) return itemsCard(ctx, guild, user, "You don't have that item any more.");
  const id = await addPending(ctx, guild, user, "use", { item: itemId });
  return box([`Use ${safe(row.name)}? Staff will be told, and it's used up.`, buttons(button(`ok:${id}`, "Use it", "primary"), button(`no:${id}`, "Back"))]);
}

/** Use it: staff are told first (a post, or a ticket); only then is the item used up. */
export async function useConfirmed(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string, itemId: number): Promise<LayoutMessage> {
  const user = event.user;
  const item = await getItem(ctx, guild, itemId);
  const row = (await inventory(ctx, guild, user.id)).find(found => found.item_id === itemId && found.qty > 0);
  if (!item || !row) return itemsCard(ctx, guild, user.id, "You don't have that item any more.");
  const s = await core.settings(guild);
  const id = await nextIds(ctx, guild, "request");
  const reply = item.reply ? `\n${noPing(item.reply)}` : "";
  let ticket: number | null = null, channel: string | null = null, message: string | null = null, said = "";
  const [answer] = REQUEST_TICKET_TYPE
    ? await core.emit("tickets:open", {
      guild, user: { id: user.id, name: user.name }, type: REQUEST_TICKET_TYPE, from: "economy", ref: `request:${id}`, heading: "From the shop",
      answers: [{ label: "Item", value: item.name }], lines: item.description ? [item.description] : [], answer: false,
    })
    : [];
  if (answer && "refused" in answer) return box([answer.refused]);
  if (answer) {
    ({ number: ticket, channel } = answer.opened);
    said = `I opened a ticket for it in ${channelMention(answer.opened.channel)}. Staff will get to it there.${reply}`;
  } else {
    channel = s.requestChannel ?? s.logChannel;
    const posted = channel
      ? await core.post({ guild, channel, purpose: "requests" }, { content: `🛎️ **${safe(user.name)}** used **${safe(item.name)}** (request ${id}).`, components: [{ type: "row", components: [button(`req:${id}`, "Done", "success")] }] })
      : null;
    if (!posted?.ok) return box(["I couldn't tell staff, so your item wasn't used. Try again later."]);
    message = posted.id;
    said = `Staff have been told. They'll get to it soon.${reply}`;
  }
  await ctx.sql.exec("update economy_inventory set qty = qty - 1 where guild_id = ? and user_id = ? and item_id = ? and qty > 0", guild, user.id, itemId);
  await ctx.sql.exec("insert into economy_requests (guild_id, id, user_id, item_id, channel, message_id, ticket, at) values (?, ?, ?, ?, ?, ?, ?, ?)", guild, id, user.id, itemId, channel, message, ticket, Date.now());
  await logUse(await book(ctx, core, guild), user.id, itemId);
  return box([said]);
}

/** Done on a request's post: staff only. */
export async function requestDone(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string, id: number): Promise<void> {
  if (!(await core.isStaff(guild, event.user.id))) return void (await ctx.reply(privately("Only staff can mark requests done.")));
  const [row] = await ctx.sql.query<{ name: string; who: string }>(
    "update economy_requests set status = 'done', done_by = ?, done_at = ? where guild_id = ? and id = ? returning (select name from economy_items i where i.guild_id = economy_requests.guild_id and i.id = item_id) as name, (select name from economy_members m where m.guild_id = economy_requests.guild_id and m.user_id = economy_requests.user_id) as who",
    event.user.id, Date.now(), guild, id);
  if (!row) return void (await ctx.reply(privately("That request is gone.")));
  if (event.message) await ctx.discord.edit(event.message.id, { content: `✅ ${safe(row.name ?? "Request")} for ${safe(row.who ?? "a member")}, done by ${safe(event.user.name)}.`, components: [] });
}

/** tickets:closed: a request that opened a ticket is done when its ticket closes. Other tickets aren't economy's. */
export async function ticketClosed(ctx: Ctx, guild: string, ticket: TicketInfo, by: string): Promise<void> {
  const id = ticket.from === "economy" ? /^request:(\d+)$/.exec(ticket.ref ?? "")?.[1] : undefined;
  if (id) await ctx.sql.exec("update economy_requests set status = 'done', done_by = ?, done_at = ? where guild_id = ? and id = ? and status = 'open'", by, Date.now(), guild, Number(id));
}
