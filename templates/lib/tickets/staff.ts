// Staff's side of a ticket: who counts as staff, claiming a ticket, joining one from the log channel's alert, and
// adding or taking out members (`ticket add-member`, `ticket remove-member`). Buttons have no `requires`, so each checks
// the person itself.
import type { CommandEvent, Ctx, InteractionEvent } from "camel-bots";
import { channelMention, errorText, fillTemplate, hasAnyRole, privately, userMention } from "../core/index.ts";
import { CLAIMED_TEXT } from "./config.ts";
import type { TicketSettings, TicketsCore } from "./settings.ts";
import { claimTicket, getTicket, setMembers, ticketIn, type Ticket } from "./store.ts";
import { ticketCard } from "./views.ts";

/** Ticket staff: one of the ticket staff roles (Tickets settings), or General's staff roles, or the server's owner. */
export async function isTicketStaff(ctx: Ctx, core: TicketsCore, guild: string, user: string, settings: TicketSettings): Promise<boolean> {
  if (settings.staffRoles.length) {
    const member = await ctx.discord.fetchMember(guild, user);
    if (member && hasAnyRole(member.roles, settings.staffRoles)) return true;
  }
  return core.isStaff(guild, user);
}

/** The open ticket a click names (`tickets:<action>:<number>`), or null once it has said why not. */
export async function clickedTicket(event: InteractionEvent, ctx: Ctx, number: number): Promise<Ticket | null> {
  const ticket = event.guild ? await getTicket(ctx, event.guild, number) : null;
  if (!ticket) await ctx.reply(privately("This ticket isn't kept any more."));
  else if (ticket.status !== "open") await ctx.reply(privately("This ticket is closed. Open a new one from the panel if you still need help."));
  else return ticket;
  return null;
}

/** Claim: a staff member says they have it. The first message shows who; the ticket is told. */
export async function claim(event: InteractionEvent, ctx: Ctx, core: TicketsCore, number: number): Promise<void> {
  const guild = event.guild!;
  const ticket = await clickedTicket(event, ctx, number);
  if (!ticket) return;
  const settings = await core.settings(guild);
  if (!(await isTicketStaff(ctx, core, guild, event.user.id, settings))) {
    await ctx.reply(privately("Only the staff can claim tickets."));
    return;
  }
  if (ticket.claimed_by || !(await claimTicket(ctx, guild, number, event.user.id))) {
    await ctx.reply(privately(`${userMention(ticket.claimed_by || event.user.id)} has claimed this ticket already.`));
    return;
  }
  ticket.claimed_by = event.user.id;
  if (event.message) await ctx.discord.edit(event.message.id, ticketCard(ticket, settings.staffRoles));
  await ctx.reply(fillTemplate(CLAIMED_TEXT, { staff: userMention(event.user.id) }));
}

/** Join, on the log channel's alert: a staff member is let into the ticket. */
export async function join(event: InteractionEvent, ctx: Ctx, core: TicketsCore, number: number): Promise<void> {
  const guild = event.guild!;
  const ticket = await clickedTicket(event, ctx, number);
  if (!ticket) return;
  if (!(await isTicketStaff(ctx, core, guild, event.user.id, await core.settings(guild)))) {
    await ctx.reply(privately("Only the staff can join tickets."));
    return;
  }
  const said = await moveMember(ctx, ticket, event.user.id, true);
  if (said) {
    await ctx.reply(privately(`I couldn't add you: ${said}`));
    return;
  }
  if (!ticket.members.includes(event.user.id)) await setMembers(ctx, guild, number, [...ticket.members, event.user.id]);
  await ctx.reply(privately(`You're in ${channelMention(ticket.channel_id)}.`));
}

/** `ticket add-member` and `ticket remove-member`, used in the ticket: staff only. */
export async function memberCommand(event: CommandEvent, ctx: Ctx, core: TicketsCore): Promise<void> {
  const guild = event.guild;
  const member = typeof event.options.member === "string" ? event.options.member : null;
  if (!guild || !member) {
    await ctx.reply(privately("Use this in a ticket, and pick a member."));
    return;
  }
  const ticket = await ticketIn(ctx, guild, event.channel);
  if (!ticket || ticket.status !== "open") {
    await ctx.reply(privately("Use this in an open ticket's thread or channel."));
    return;
  }
  if (!(await isTicketStaff(ctx, core, guild, event.user.id, await core.settings(guild)))) {
    await ctx.reply(privately("Only the staff can add or remove people."));
    return;
  }
  const adding = event.name === "add-member";
  if (!adding && member === ticket.opener_id) {
    await ctx.reply(privately("That's who opened the ticket: close it instead."));
    return;
  }
  const said = await moveMember(ctx, ticket, member, adding);
  if (said) {
    await ctx.reply(privately(`I couldn't ${adding ? "add" : "remove"} them: ${said}`));
    return;
  }
  const members = adding ? [...new Set([...ticket.members, member])] : ticket.members.filter(id => id !== member);
  await setMembers(ctx, guild, ticket.number, members);
  await ctx.reply(adding ? `➕ Added ${userMention(member)} to this ticket.` : `➖ Took ${userMention(member)} out of this ticket.`);
}

/** Into (or out of) a ticket's thread or channel: null when done, else Discord's reason. */
async function moveMember(ctx: Ctx, ticket: Ticket, user: string, into: boolean): Promise<string | null> {
  try {
    if (into) await ctx.discord.addMember(ticket.channel_id, user);
    else await ctx.discord.removeMember(ticket.channel_id, user);
    return null;
  } catch (error) {
    return errorText(error);
  }
}
