// A ticket's life between messages: every message updates who it waits on (the cheap path: one query outside a
// ticket), and one `check` timer per ticket does what is due next: remind staff (sooner for urgent ones), ask a quiet
// member if it can close, close it, or close it because the opener left. An `after` timer ends a closed ticket's window
// (the thread archived, the channel deleted), and the daily sweep wipes old words and finds threads deleted by hand.
import type { Ctx, MessageEvent } from "camel-bots";
import { errorText, isBusy, timestamp, userMention, type Sweep, type Timer } from "../core/index.ts";
import { PRIORITY_FACTORS, RETENTION, TEXT } from "./config.ts";
import type { TicketSettings, TicketsCore } from "./settings.ts";
import { forgetOld, getTicket, quietTickets, save, ticketIn, type Ticket } from "./store.ts";
import { closeRequest, closedCard, closesAt, fill, isGone, joinClaimRow, markGone, named, refreshCards, sendIn, span, staffCard, typeName, waitsOnStaff } from "./cards.ts";
import { notify } from "./staff.ts";
import { closeTicket } from "./close.ts";

const FACTORS = [PRIORITY_FACTORS.low, PRIORITY_FACTORS.normal, PRIORITY_FACTORS.high, PRIORITY_FACTORS.urgent];

/** What a ticket's check timer does next, and when: remind the staff, ask the member, or close it. */
export function nextCheck(t: Ticket, s: TicketSettings): { at: number; what: "remind" | "ask" | "close" } | null {
  if (t.status !== "open") return null;
  if (t.close_asked_at) return { at: closesAt(t, s), what: "close" };
  if (!waitsOnStaff(t)) return s.quietClose ? { at: t.last_at + s.quietClose / 2, what: "ask" } : null;
  // Two reminders: after "Remind staff after" (scaled by priority), and at 4 times that.
  if (!s.remindStaff || t.reminders >= 2) return null;
  return { at: Math.max(t.last_at, t.asked_at) + s.remindStaff * (FACTORS[t.priority] ?? 1) * (t.reminders ? 4 : 1), what: "remind" };
}

/** Set (or cancel) a ticket's check timer for what is due next. */
export async function setCheck(ctx: Ctx, core: TicketsCore, t: Ticket, s?: TicketSettings): Promise<void> {
  const next = nextCheck(t, s ?? (await core.settings(t.guild_id)));
  const ref = { guild: t.guild_id, kind: "check", key: String(t.number) };
  await (next ? core.timers.set({ ...ref, when: new Date(next.at) }) : core.timers.cancel(ref));
}

/**
 * Every message in the bot's channels. Outside a ticket: one indexed query, then nothing. In one: one write (who wrote
 * last and since when, the first answer, staff who helped), the check timer when the side flips, and a queued AI job
 * for the opener's own words. Messages addressed to other camel bots (forOtherBot) count as activity too; only the
 * opener's own, not for another bot, go to the AI. It answers nothing itself, and never STOPs.
 */
export async function onMessage(event: MessageEvent, ctx: Ctx, core: TicketsCore): Promise<void> {
  if (!event.guild || event.message.fromBot) return;
  const t = await ticketIn(ctx, event.guild, event.channel, true);
  if (!t) return;
  const now = event.at || Date.now(), user = event.user.id;
  const side = user === t.opener_id || t.members.includes(user) ? "member" : "staff";
  const flip = (side === "member") !== waitsOnStaff(t);
  // While it waits on staff, it waits since the member's first message; each staff message restarts the quiet clock.
  const fields: Partial<Ticket> = { last_side: side, last_at: flip || side === "staff" ? now : t.last_at, reminders: flip ? 0 : t.reminders };
  if (side === "member") Object.assign(fields, { last_member_at: now, close_asked_at: 0, close_reason: t.close_asked_at ? "" : t.close_reason });
  else {
    if (!t.first_reply_at) Object.assign(fields, { first_reply_at: now, first_reply_by: user });
    if (!t.helpers.includes(user)) fields.helpers = [...t.helpers, user];
    if (t.ai_state === "waiting" || t.ai_state === "answering") fields.ai_state = "off";
  }
  const text = user === t.opener_id && !event.message.forOtherBot ? event.message.content.trim() : "";
  const ai = text && (t.ai_state === "" || t.ai_state === "answering") ? (await core.settings(event.guild)).ai !== "off" : null;
  if (ai !== null) fields.ai_state = ai ? "waiting" : "off";
  const asked = t.close_asked_at;
  await save(ctx, t, fields);
  if (flip || asked) await setCheck(ctx, core, t);
  // The first words of a ticket without a form get the triage; later ones, while the AI answers, another answer.
  if (ai) await core.queue.add(event.guild, t.ai_answers ? "answer" : "triage", [{ n: t.number, text, answer: true }], "other");
}

/** The check timer: judged by its due time (a preview's early alarm sees what live would), then set for the next. */
export async function checkTimer(timer: Timer, ctx: Ctx, core: TicketsCore): Promise<void> {
  const t = await getTicket(ctx, timer.guild, Number(timer.key));
  const s = await core.settings(timer.guild);
  const next = t && nextCheck(t, s);
  if (!t || !next) return;
  if (next.at > timer.due) return core.timers.set({ guild: timer.guild, kind: "check", key: timer.key, when: new Date(next.at) });
  // camel's shared app has no member-leave events, so the opener is looked up when it matters.
  if (!(await core.member(t.guild_id, t.opener_id))) {
    return void (await closeTicket(ctx, core, t, { by: "", reason: fill(TEXT.leftReason, { user: t.opener_name }), left: true }));
  }
  if (next.what === "close") return void (await closeTicket(ctx, core, t, { by: "", reason: t.close_reason || fill(TEXT.quietReason, { wait: span(next.at - t.last_at) }) }));
  if (next.what === "ask") await askToClose(ctx, core, t, s, null, timer.due);
  else await remind(ctx, core, t, s);
  await setCheck(ctx, core, t, s);
}

/** The close request: from staff ("Ask them first", their reason kept for the close) or for a quiet ticket. */
export async function askToClose(ctx: Ctx, core: TicketsCore, t: Ticket, s: TicketSettings, staff: string | null, at: number, reason = ""): Promise<void> {
  await save(ctx, t, { close_asked_at: at, close_reason: reason });
  const values = { opener: userMention(t.opener_id), staff: staff ? named(t, staff) : "", wait: span(s.quietClose / 2), when: timestamp(closesAt(t, s)) };
  await sendIn(ctx, core, t, closeRequest(t.number, fill(staff ? TEXT.askStaff : TEXT.askQuiet, values)));
  await refreshCards(ctx, core, t);
}

/** A reminder that it waits on staff: to its claimer, else to the pinged; under the staff card, else in the ticket. */
async function remind(ctx: Ctx, core: TicketsCore, t: Ticket, s: TicketSettings): Promise<void> {
  const wait = span(s.remindStaff * (FACTORS[t.priority] ?? 1) * (t.reminders ? 4 : 1));
  await save(ctx, t, { reminders: t.reminders + 1 });
  await notify(ctx, core, t, here => {
    const text = fill((here.claimer ? [TEXT.remindClaimer, TEXT.remindClaimerIn] : [TEXT.remindTeam, TEXT.remindTeamIn])[here.inTicket ? 1 : 0]!,
      { type: typeName(t), number: t.number, wait, people: here.people, staff: here.people });
    return here.inTicket || here.claimer ? text : { content: text, components: [joinClaimRow(t.number)] };
  }, { purpose: "remind", claimer: true });
}

/** A closed ticket's window is over: its buttons go, a thread is archived (still locked), a channel deleted. */
export async function afterTimer(timer: Timer, ctx: Ctx, core: TicketsCore): Promise<void> {
  const t = await getTicket(ctx, timer.guild, Number(timer.key));
  if (t?.status !== "closed") return;
  const s = await core.settings(t.guild_id), over = Math.max(Date.now(), timer.due + 1);
  if (t.closed_message_id) await ctx.discord.edit(t.closed_message_id, closedCard(t, s, over), t.channel_id).catch(() => undefined);
  if (t.staff_message_id) await ctx.discord.edit(t.staff_message_id, staffCard(t, s, { now: over }), t.staff_channel_id).catch(() => undefined);
  try {
    await (t.kind === "thread" ? ctx.discord.editThread(t.channel_id, { archived: true, locked: true }) : ctx.discord.deleteChannel(t.channel_id, { reason: `Ticket #${t.number} closed` }));
  } catch (error) {
    // Busy: the timer runs again, rather than the clean-up being given up on.
    if (isBusy(error)) throw error;
    if (!isGone(error)) await core.problem(t.guild_id, "delete", `Couldn't ${t.kind === "thread" ? "archive" : "delete"} closed ticket #${t.number}. ${errorText(error)}`);
  }
}

/** Daily: people's words wiped at 90 days, rows deleted at 400; open tickets quiet for a week checked for a deleted thread. */
export async function sweep(run: Sweep, ctx: Ctx, core: TicketsCore): Promise<void> {
  if (!run.daily) return;
  await forgetOld(ctx, run.at, RETENTION);
  for (const t of await quietTickets(ctx, run.at - 7 * 86_400_000)) {
    if (core.timeLeft() < 4_000) return;
    // A busy Discord ends the sweep: this ticket isn't marked checked, so the next sweep starts with it.
    const gone = await ctx.discord.getChannel(t.channel_id).then(() => false, error => (isBusy(error) ? undefined : isGone(error)));
    if (gone === undefined) return;
    await (gone ? markGone(ctx, core, t) : save(ctx, t, { checked_at: run.at }));
  }
}
