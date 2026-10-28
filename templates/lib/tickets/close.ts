// Closing a ticket: Close asks first (privately), then the ticket is closed for good: its first message loses its
// buttons, the ticket is told, a transcript goes to the log channel, and a thread is archived and locked, or a channel
// made read-only and deleted `deleteAfter` later (a core timer). A closed ticket is never reopened: a new one is opened.
import type { Ctx, InteractionEvent } from "camel-bots";
import { errorText, privately, type Timer } from "../core/index.ts";
import type { TicketSettings, TicketsCore } from "./settings.ts";
import { closeTicket, type Ticket } from "./store.ts";
import { isTicketStaff, clickedTicket } from "./staff.ts";
import { postTranscript } from "./transcript.ts";
import { closeConfirm, closedText, ticketCard } from "./views.ts";

/** Close: who opened the ticket or the staff are asked to confirm. */
export async function closeClick(event: InteractionEvent, ctx: Ctx, core: TicketsCore, number: number): Promise<void> {
  const ticket = await clickedTicket(event, ctx, number);
  if (!ticket || !(await mayClose(event, ctx, core, ticket, await core.settings(event.guild!)))) return;
  await ctx.reply(closeConfirm(ticket));
}

/** The confirm button: close it now. */
export async function closeConfirmed(event: InteractionEvent, ctx: Ctx, core: TicketsCore, number: number): Promise<void> {
  const guild = event.guild!;
  const ticket = await clickedTicket(event, ctx, number);
  const settings = await core.settings(guild);
  if (!ticket || !(await mayClose(event, ctx, core, ticket, settings))) return;
  const at = Date.now();
  if (!(await closeTicket(ctx, guild, number, event.user.id, at))) {
    await ctx.reply(privately("This ticket is closed already."));
    return;
  }
  Object.assign(ticket, { status: "closed", closed_by: event.user.id, closed_at: at });
  const deleteAt = ticket.kind === "channel" ? at + settings.deleteAfter : null;
  if (ticket.message_id) {
    await ctx.discord.edit(ticket.message_id, ticketCard(ticket, settings.staffRoles), ticket.channel_id)
      .catch(error => core.log(`ticket #${number}: its first message wasn't updated: ${errorText(error)}`));
  }
  await ctx.reply(closedText(ticket, deleteAt));
  if (settings.transcripts && settings.logChannel) await postTranscript(ctx, core, guild, ticket, event.user.name, settings.logChannel);
  if (deleteAt === null) await lockThread(ctx, core, guild, ticket);
  else await shutChannel(ctx, core, guild, ticket, deleteAt);
}

/** Who opened it, or the staff; anyone else is told so. */
async function mayClose(event: InteractionEvent, ctx: Ctx, core: TicketsCore, ticket: Ticket, settings: TicketSettings): Promise<boolean> {
  if (event.user.id === ticket.opener_id || (await isTicketStaff(ctx, core, event.guild!, event.user.id, settings))) return true;
  await ctx.reply(privately("Only the staff, or who opened this ticket, can close it."));
  return false;
}

async function lockThread(ctx: Ctx, core: TicketsCore, guild: string, ticket: Ticket): Promise<void> {
  try {
    await ctx.discord.editThread(ticket.channel_id, { archived: true, locked: true });
  } catch (error) {
    await core.problem(guild, "close", `Couldn't lock ticket #${ticket.number}'s thread: ${errorText(error)}`);
  }
}

/** Its people may read but not write; the channel goes at `deleteAt`. */
async function shutChannel(ctx: Ctx, core: TicketsCore, guild: string, ticket: Ticket, deleteAt: number): Promise<void> {
  for (const user of ticket.members) {
    await ctx.discord.setPermissions(ticket.channel_id, { user }, { allow: ["view", "history"], deny: ["send"] }, { reason: `Ticket #${ticket.number} closed` })
      .catch(error => core.log(`ticket #${ticket.number}: couldn't make it read-only for ${user}: ${errorText(error)}`));
  }
  await core.timers.set({ guild, kind: "delete", key: String(ticket.number), when: new Date(deleteAt), data: { channel: ticket.channel_id } });
}

/** A closed ticket's channel, deleted when its timer comes due. One deleted already is fine. */
export async function deleteClosed(timer: Timer, ctx: Ctx, core: TicketsCore): Promise<void> {
  const channel = (timer.data as { channel?: string } | null)?.channel;
  if (!channel) return;
  try {
    await ctx.discord.deleteChannel(channel, { reason: `Ticket #${timer.key} closed` });
  } catch (error) {
    if (!/doesn't exist|unknown channel/i.test(errorText(error))) await core.problem(timer.guild, "delete", `Couldn't delete closed ticket #${timer.key}'s channel: ${errorText(error)}`);
  }
}
