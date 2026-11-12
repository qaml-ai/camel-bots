// Tickets: private help tickets from a panel. `/ticket panel` posts it at once; members open a private thread (or
// channel) per ticket, staff hear about it by name, an AI answers only what the server's FAQ answers, quiet tickets
// close themselves politely, and closed ones leave a rating and a transcript. Other modules open and close tickets on
// the bus (events.ts) and read them through the registry (api.ts). README.md says what to change where.
import type { Command, Ctx, InteractionEvent, Modal } from "camel-bots";
import { defineModule, fitText, idParts, pageOf } from "../core/index.ts";
import { FORMS, ROLE_PINGS, TEXT, TICKET_TYPES, TRANSCRIPT_DM } from "./config.ts";
import { SETTINGS, type TicketsCore } from "./settings.ts";
import { MIGRATIONS, getTicket, type Ticket } from "./store.ts";
import { formName, showPrivately, tell } from "./cards.ts";
import { panelCommand, panelText, settingsChanged, setupClick, syncTimer } from "./setup.ts";
import { openClick, openCommand, staffCardTimer } from "./open.ts";
import { claim, isTicketStaff, join, memberCommand, move, note, pingMe, prioritize, take, unclaim } from "./staff.ts";
import { againTimer, closeCommand, closeForm, closeYes, getCopy, rate, reopen, solvedByAi, staffClose, stillNeed } from "./close.ts";
import { afterTimer, checkTimer, onMessage, sweep } from "./timers.ts";
import { aiJob, needPerson } from "./ai.ts";
import { transcriptJob } from "./transcript.ts";
import { queueCard, statsCard } from "./queue.ts";
import { LISTENERS } from "./events.ts";
import { ticketsApi } from "./api.ts";
import { dashboardUi } from "./dashboard.ts";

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
  ...Object.fromEntries(TICKET_TYPES.filter(type => type.questions?.length).map(type => [formName(type), { title: fitText(type.formTitle ?? `${type.name} ticket`, 45), fields: type.questions!.slice(0, 5) }])),
  ...FORMS,
};

type Who = "staff" | "opener" | "openerOrStaff" | "inIt";
type Run = (event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket, arg: string) => Promise<void>;

/**
 * A ticket's buttons, selects and forms (`tickets:<action>:<number>[:<arg>]`): who may press each (staff of its type,
 * the opener, either, or anyone in it), whether it must be open or closed, what others are told, and what it does.
 */
const ACTIONS: Record<string, { who: Who; state?: "open" | "closed"; refusal: string; run: Run }> = {
  join: { who: "staff", state: "open", refusal: TEXT.onlyStaffJoin, run: join },
  claim: { who: "staff", state: "open", refusal: TEXT.onlyStaffClaim, run: claim },
  take: { who: "staff", state: "open", refusal: TEXT.onlyStaffClaim, run: take },
  unclaim: { who: "staff", state: "open", refusal: TEXT.onlyStaff, run: unclaim },
  note: { who: "staff", state: "open", refusal: TEXT.onlyStaff, run: note },
  move: { who: "staff", state: "open", refusal: TEXT.onlyStaff, run: move },
  prio: { who: "staff", state: "open", refusal: TEXT.onlyStaff, run: prioritize },
  sclose: { who: "staff", state: "open", refusal: TEXT.onlyStaff, run: staffClose },
  close: { who: "openerOrStaff", state: "open", refusal: TEXT.mayNotClose, run: closeForm },
  solved: { who: "opener", state: "open", refusal: TEXT.onlyOpener, run: solvedByAi },
  human: { who: "openerOrStaff", state: "open", refusal: TEXT.onlyOpener, run: (event, ctx, core, t) => needPerson(ctx, core, t) },
  done: { who: "openerOrStaff", state: "open", refusal: TEXT.onlyOpener, run: closeYes },
  keep: { who: "opener", state: "open", refusal: TEXT.onlyOpener, run: stillNeed },
  rate: { who: "opener", state: "closed", refusal: TEXT.onlyOpenerRate, run: (event, ctx, core, t, stars) => rate(event, ctx, core, t, Number(stars)) },
  rnote: { who: "opener", state: "closed", refusal: TEXT.onlyOpenerRate, run: (event, ctx, core, t) => rate(event, ctx, core, t, t.rating, event.fields?.comment ?? "") },
  reopen: { who: "openerOrStaff", state: "closed", refusal: TEXT.onlyStaff, run: reopen },
  copy: { who: "inIt", refusal: TEXT.onlyStaff, run: getCopy },
};

/** Whether someone may press a ticket's button, by its rule. */
async function mayPress(ctx: Ctx, core: TicketsCore, t: Ticket, user: string, who: Who): Promise<boolean> {
  const theirs = user === t.opener_id || (who === "inIt" && t.members.includes(user));
  if (who === "opener" || (theirs && who !== "staff")) return theirs;
  return isTicketStaff(ctx, core, t.guild_id, user, t.type);
}

/** A click on a ticket's button: its rule checked once, then its action. */
async function ticketClick(event: InteractionEvent, ctx: Ctx, core: TicketsCore, action: string, number: string, arg: string): Promise<void> {
  const rule = ACTIONS[action];
  const t = rule ? await getTicket(ctx, event.guild!, Number(number)) : null;
  if (!rule) return;
  if (!t) return tell(ctx, TEXT.ticketGone);
  if (!(await mayPress(ctx, core, t, event.user.id, rule.who))) return tell(ctx, rule.refusal);
  // A closed ticket's old buttons say so; a reopened ticket's closed-card buttons are gone already.
  if (rule.state === "open" && t.status !== "open") return tell(ctx, action === "close" || action === "sclose" ? TEXT.alreadyClosed : TEXT.ticketClosed);
  if (rule.state === "closed" && t.status !== "closed") return;
  await rule.run(event, ctx, core, t, arg);
}

/** The queue card's buttons (`tickets:q:<page>`, `tickets:q:stats:<days>`) and Ping me on it (`tickets:pingme:q`). */
async function queueClick(event: InteractionEvent, ctx: Ctx, core: TicketsCore, notice = ""): Promise<void> {
  const [, first, second] = idParts(event.customId);
  const guild = event.guild!, user = event.user.id;
  const shown = first === "stats" ? await statsCard(ctx, core, guild, user, Number(second) || 0)
    : await queueCard(ctx, core, guild, user, notice ? 0 : pageOf(event.customId, "tickets:q"), notice);
  await (shown ? showPrivately(ctx, event, shown) : tell(ctx, TEXT.onlyStaffQueue));
}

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
  // history: transcripts and the FAQ channel. mentionRoles: the Ping a role setting's ping (only with ROLE_PINGS).
  manifest: { channels: true, roles: true, history: true, ...(ROLE_PINGS ? { mentionRoles: true } : {}), messages: TRANSCRIPT_DM, commands: COMMANDS, modals: MODALS },

  // Reads every message in its tickets and answers none itself (timers.ts).
  message: onMessage,

  async command(event, ctx, core) {
    if (event.name === "panel") return panelCommand(event, ctx, core);
    if (event.name === "open") return openCommand(event, ctx);
    if (event.name === "close") return closeCommand(event, ctx, core);
    if (event.name === "queue") {
      const shown = event.guild ? await queueCard(ctx, core, event.guild, event.user.id, 0) : null;
      return shown ? void (await ctx.reply(shown)) : tell(ctx, TEXT.onlyStaffQueue);
    }
    return memberCommand(event, ctx, core);
  },

  async interaction(event, ctx, core) {
    if (!event.guild) return;
    const [action = "", first = "", second = ""] = idParts(event.customId);
    if (action === "open") return openClick(event, ctx, core, first || event.values?.[0] || "");
    if (action === "setup") return setupClick(event, ctx, core, first, second);
    if (action === "q") return queueClick(event, ctx, core);
    if (action !== "pingme") return ticketClick(event, ctx, core, action, first, second);
    // Ping me edits the queue card it is on; elsewhere it answers privately.
    const said = await pingMe(event, ctx, core);
    return first === "q" ? queueClick(event, ctx, core, said) : tell(ctx, said);
  },

  async timer(timer, ctx, core) {
    if (timer.kind === "check") await checkTimer(timer, ctx, core);
    if (timer.kind === "after") await afterTimer(timer, ctx, core);
    if (timer.kind === "staffcard") await staffCardTimer(timer, ctx, core);
    if (timer.kind === "again") await againTimer(timer, ctx, core);
    if (timer.kind === "sync") await syncTimer(timer, ctx, core);
  },

  async job(job, ctx, core) {
    if (job.kind === "transcript") await transcriptJob(job, ctx, core);
    else await aiJob(job, ctx, core);
  },

  sweep,
  settingsChanged,
  panelText,
  // The FAQ channel isn't used when the help desk is in the bot (its notes are the FAQ), and Ping a role is off (ROLE_PINGS).
  hidden: (guild, ctx, core) => [...(core.module("helpdesk") ? (["faqChannel"] as const) : []), ...(ROLE_PINGS ? [] : (["pingRole"] as const))],
  on: LISTENERS,
  api: ticketsApi,
  ui: dashboardUi,
});
