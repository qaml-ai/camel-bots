// What other modules may read (core.module("tickets")), with tickets' own ctx and core bound, so callers pass neither:
// who is ticket staff (the store's order buttons), the ticket in a channel or by number, and the FAQ (the help desk
// imports it once as notes). Reads only: anything that changes a ticket is an event (events.ts).
import type { Ctx } from "camel-bots";
import type { Apis } from "../core/index.ts";
import { FAQ } from "./config.ts";
import type { TicketsCore } from "./settings.ts";
import { getFaq, getTicket, info, ticketIn, type Ticket } from "./store.ts";
import { isTicketStaff } from "./staff.ts";

const shown = (t: Ticket | null) => (t ? info(t) : null);

export function ticketsApi(ctx: Ctx, core: TicketsCore): Apis["tickets"] {
  return {
    isTicketStaff: (guild, user, type) => isTicketStaff(ctx, core, guild, user, type),
    ticketIn: async (guild, channel) => shown(await ticketIn(ctx, guild, channel)),
    getTicket: async (guild, number) => shown(await getTicket(ctx, guild, number)),
    faqText: async guild => [FAQ.trim(), (await getFaq(ctx, guild)).text].filter(Boolean).join("\n\n"),
  };
}
