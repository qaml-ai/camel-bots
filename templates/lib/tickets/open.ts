// Opening a ticket, from the panel: its button (after the type's form, when it has questions) or its select. At most
// `maxOpen` open tickets of a type a person; a private thread in the panel's channel or a private channel (the `where`
// setting) named `<type>-<number>`; a first message with Claim and Close; an alert with a Join button in the log channel.
import type { Ctx, InteractionEvent } from "camel-bots";
import { card, channelMention, errorText, fitText, joinList, privately } from "../core/index.ts";
import { formName, ticketType, type TicketType } from "./config.ts";
import type { TicketSettings, TicketsCore } from "./settings.ts";
import { insertTicket, nextNumber, openTicketsOf, type Answer, type Ticket } from "./store.ts";
import { OPEN, staffAlert, ticketCard } from "./views.ts";

/** A click on the panel (`tickets:open:<type>`, or its select `tickets:open`), or the type's form sent. */
export async function openClick(event: InteractionEvent, ctx: Ctx, core: TicketsCore, typeId: string): Promise<void> {
  const guild = event.guild;
  const type = ticketType(typeId);
  if (!guild || !type) {
    await ctx.reply(privately("That kind of ticket isn't offered any more."));
    return;
  }
  // A select can't open each type's own form: a type with questions gets a button that does.
  if (type.questions?.length && !event.modal) {
    await ctx.reply(card({
      title: `${type.emoji} ${type.name}`, text: "Answer a few questions to open your ticket.", ephemeral: true,
      rows: [{ type: "row", components: [{ type: "button", customId: `${OPEN}:${type.id}`, label: "Open the form", style: "primary", modal: formName(type) }] }],
    }));
    return;
  }
  const answers: Answer[] = (type.questions ?? [])
    .map(question => ({ label: question.label, value: fitText((event.fields?.[question.id] ?? "").trim(), 1000) }))
    .filter(answer => answer.value);
  await openTicket(event, ctx, core, guild, type, answers);
}

async function openTicket(event: InteractionEvent, ctx: Ctx, core: TicketsCore, guild: string, type: TicketType, answers: Answer[]): Promise<void> {
  const settings = await core.settings(guild);
  const open = await openTicketsOf(ctx, guild, event.user.id, type.id);
  if (open.length >= settings.maxOpen) {
    const where = joinList(open.filter(Boolean).map(channelMention));
    await ctx.reply(privately(`You have ${open.length === 1 ? "a" : open.length} ${type.name} ticket${open.length === 1 ? "" : "s"} open already${where ? `: ${where}` : ""}.`));
    return;
  }
  const number = await nextNumber(ctx, guild);
  let channel: string;
  try {
    channel = await makeTicketChannel(event, ctx, settings, `${type.id}-${number}`, type);
  } catch (error) {
    const said = fitText(errorText(error), 300);
    core.log(`couldn't open ticket ${type.id}-${number}: ${said}`);
    await core.problem(guild, "open", `Couldn't open a ticket in ${channelMention(event.channel)}: ${said}`);
    await ctx.reply(privately(`I couldn't open your ticket: ${said}\nTell the server's staff.`));
    return;
  }
  const ticket: Ticket = {
    number, type: type.id, opener_id: event.user.id, opener_name: event.user.name, kind: settings.where, channel_id: channel, message_id: "",
    status: "open", claimed_by: "", answers, members: [event.user.id], opened_at: Date.now(), closed_at: 0, closed_by: "",
  };
  try {
    ticket.message_id = (await ctx.discord.send(channel, ticketCard(ticket, settings.staffRoles))).id;
  } catch (error) {
    core.log(`ticket ${type.id}-${number}: its first message wasn't sent: ${errorText(error)}`);
  }
  await insertTicket(ctx, guild, ticket);
  if (settings.logChannel) await core.post({ guild, channel: settings.logChannel, purpose: "log" }, staffAlert(ticket, settings.staffRoles));
  await core.problem(guild, "open", null);
  await ctx.reply(privately(`Your ticket is open: ${channelMention(channel)}`));
}

/** A private thread in the panel's channel (its opener in it), or a private channel the staff roles see. */
async function makeTicketChannel(event: InteractionEvent, ctx: Ctx, settings: TicketSettings, name: string, type: TicketType): Promise<string> {
  if (settings.where === "channel") {
    const made = await ctx.discord.createChannel({
      name, members: [event.user.id], roles: settings.staffRoles.slice(0, 24), topic: `${type.name} ticket for ${event.user.name}`,
      ...(settings.category ? { category: settings.category } : {}),
    });
    return made.id;
  }
  const made = await ctx.discord.createThread(event.channel, { name, private: true, members: [event.user.id] });
  return made.id;
}
