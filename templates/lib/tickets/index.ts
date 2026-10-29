// Tickets: private help tickets from a panel. `/ticket panel` posts it at once; members open a private thread (or
// channel) per ticket, staff hear about it by name, an AI answers only what the server's FAQ answers, quiet tickets
// close themselves politely, and closed ones leave a rating and a transcript. Other modules open and close tickets on
// the bus (events.ts) and read them through the registry (api.ts). README.md says what to change where.
import type { Command, InteractionEvent, Ctx, Modal } from "camel-bots";
import { defineModule, fitText, idParts, pageOf, privately } from "../core/index.ts";
import { FORMS, TEXT, TICKET_TYPES, TRANSCRIPT_DM } from "./config.ts";
import { SETTINGS, type TicketsCore } from "./settings.ts";
import { MIGRATIONS, getTicket, type Ticket } from "./store.ts";
import { formName, showPrivately } from "./cards.ts";
import { panelCommand, panelText, settingsChanged, setupClick } from "./setup.ts";
import { openClick, openCommand } from "./open.ts";
import { claim, isTicketStaff, join, memberCommand, move, note, pingMe, prioritize, take, unclaim } from "./staff.ts";
import { closeByPerson, closeCommand, closeRequestClick, getCopy, rate, reopen, solvedByAi, staffClose } from "./close.ts";
import { afterTimer, checkTimer, onMessage, sweep } from "./timers.ts";
import { answerJob, needPerson, triageJob } from "./ai.ts";
import { transcriptJob } from "./transcript.ts";
import { queueCard, statsCard } from "./queue.ts";
import { LISTENERS } from "./events.ts";
import { ticketsApi } from "./api.ts";

const COMMANDS: Command[] = [
  { name: "panel", group: "ticket", description: "Post the ticket panel here and set up tickets", requires: ["manageServer"], ephemeral: true },
  { name: "open", group: "ticket", description: "Open a ticket", ephemeral: true },
  { name: "close", group: "ticket", description: "Close this ticket", options: [{ name: "reason", description: "Why (they'll see it)", type: "string" }] },
  { name: "add-member", group: "ticket", description: "Let someone into this ticket", options: [{ name: "member", description: "Who", type: "user", required: true }] },
  { name: "remove-member", group: "ticket", description: "Take someone out of this ticket", options: [{ name: "member", description: "Who", type: "user", required: true }] },
  { name: "queue", group: "ticket", description: "Staff: The open tickets, oldest first, and stats", ephemeral: true },
];

/** A form for each type with questions (`tickets-<type>`), and tickets' own five. */
const MODALS: Record<string, Modal> = {
  ...Object.fromEntries(TICKET_TYPES.filter(type => type.questions?.length).map(type => [formName(type), {
    title: fitText(type.formTitle ?? `${type.name} ticket`, 45), fields: type.questions!.slice(0, 5),
  }])),
  ...FORMS,
};

type Action = (event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket, arg: string) => Promise<void>;

/** A ticket's buttons, selects and forms: `tickets:<action>:<number>[:<arg>]`. */
const ACTIONS: Record<string, Action> = {
  claim, unclaim, join, take, note, move, prio: prioritize, sclose: staffClose, solved: solvedByAi, reopen, copy: getCopy,
  close: (event, ctx, core, t) => closeByPerson(event, ctx, core, t),
  done: (event, ctx, core, t) => closeRequestClick(event, ctx, core, t, true),
  keep: (event, ctx, core, t) => closeRequestClick(event, ctx, core, t, false),
  rate: (event, ctx, core, t, stars) => rate(event, ctx, core, t, Number(stars)),
  rnote: (event, ctx, core, t) => rate(event, ctx, core, t, t.rating, event.fields?.comment ?? ""),
  human: async (event, ctx, core, t) => {
    if (t.status !== "open") return void (await ctx.reply(privately(TEXT.ticketClosed)));
    if (event.user.id !== t.opener_id && !(await isTicketStaff(ctx, core, event.guild!, event.user.id, t.type))) return void (await ctx.reply(privately(TEXT.onlyOpener)));
    await needPerson(ctx, core, event.guild!, t, event.message?.id);
  },
};

export default defineModule({
  id: "tickets",
  title: "Tickets",
  description: "Private tickets from a panel: staff pings, AI first answers from your FAQ, ratings and transcripts.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // Staff buttons check isTicketStaff (staff.ts); transcripts use the server's time zone.
  staff: true,
  timezone: true,
  // channels: tickets' threads and channels. roles: adding people to them (and channel tickets' permissions).
  // history: transcripts and the FAQ channel. mentionRoles: the Ping a role setting.
  manifest: { channels: true, roles: true, history: true, mentionRoles: true, ...(TRANSCRIPT_DM ? { messages: true } : {}), commands: COMMANDS, modals: MODALS },

  // Reads every message in its tickets, never STOPs (see timers.ts): it answers none itself.
  message: onMessage,

  async command(event, ctx, core) {
    if (event.name === "panel") return panelCommand(event, ctx, core);
    if (event.name === "open") return openCommand(event, ctx);
    if (event.name === "close") return closeCommand(event, ctx, core);
    if (event.name === "add-member" || event.name === "remove-member") return memberCommand(event, ctx, core);
    if (event.name === "queue") return ctx.reply((event.guild && (await queueCard(ctx, core, event.guild, event.user.id, 0))) || privately(TEXT.onlyStaffQueue));
  },

  async interaction(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return;
    const [action = "", first = "", second = ""] = idParts(event.customId);
    if (action === "open") return openClick(event, ctx, core, first || event.values?.[0] || "");
    if (action === "setup") return setupClick(event, ctx, core, first, second);
    if (action === "pingme" || action === "q") {
      const said = action === "pingme" ? await pingMe(event, ctx, core) : "";
      if (action === "pingme" && first !== "q") return void (await ctx.reply(privately(said)));
      const shown = first === "stats" ? await statsCard(ctx, core, guild, event.user.id, Number(second) || 0)
        : await queueCard(ctx, core, guild, event.user.id, action === "q" ? pageOf(event.customId, "tickets:q") : 0, said);
      if (!shown) return void (await ctx.reply(privately(TEXT.onlyStaffQueue)));
      return showPrivately(ctx, event, shown);
    }
    const run = ACTIONS[action];
    if (!run) return;
    const t = await getTicket(ctx, guild, Number(first));
    if (!t) return void (await ctx.reply(privately(TEXT.ticketGone)));
    await run(event, ctx, core, t, second);
  },

  async timer(timer, ctx, core) {
    if (timer.kind === "check") await checkTimer(timer, ctx, core);
    else if (timer.kind === "after") await afterTimer(timer, ctx, core);
  },

  async job(job, ctx, core) {
    if (job.kind === "triage") await triageJob(job, ctx, core);
    else if (job.kind === "answer") await answerJob(job, ctx, core);
    else if (job.kind === "transcript") await transcriptJob(job, ctx, core);
  },

  sweep,
  settingsChanged,
  panelText,
  // The FAQ channel isn't used when the help desk is in the bot: its notes are the FAQ.
  hidden: (guild, ctx, core) => (core.module("helpdesk") ? ["faqChannel"] : []),
  on: LISTENERS,
  api: ticketsApi,
});
