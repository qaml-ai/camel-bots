// A ticket's life between messages: every message updates who we wait on (the cheap path, one query outside tickets),
// and one `check` timer per ticket does what is due next: remind staff (by priority), ask a quiet member if it can
// close, close it, or close it because the opener left. An `after` timer ends a closed ticket's window (archive the
// thread, delete the channel), and the daily sweep wipes old words and finds tickets whose thread was deleted.
import type { Ctx, MessageEvent } from "camel-bots";
import { errorText, timestamp, userMention, type Sweep, type Timer } from "../core/index.ts";
import { PRIORITY_FACTORS, RETENTION, TEXT } from "./config.ts";
import type { TicketSettings, TicketsCore } from "./settings.ts";
import { forgetOld, getTicket, openTicketIn, quietTickets, updateTicket, type Ticket } from "./store.ts";
import { closeRequest, closedCard, closesAt, fill, isGone, joinClaimRow, markGone, mentions, refreshCards, sendIn, span, staffCard, typeName, waitsOnStaff } from "./cards.ts";
import { notify } from "./staff.ts";
import { closeTicket } from "./close.ts";

const DAY = 86_400_000;
const FACTORS = [PRIORITY_FACTORS.low, PRIORITY_FACTORS.normal, PRIORITY_FACTORS.high, PRIORITY_FACTORS.urgent];

/** What a ticket's check timer does next, and when: remind the staff, ask the member, or close it. */
export function nextCheck(t: Ticket, s: TicketSettings): { at: number; what: "remind" | "ask" | "close" } | null {
  if (t.status !== "open") return null;
  if (t.close_asked_at) return { at: closesAt(t, s), what: "close" };
  if (waitsOnStaff(t)) {
    if (!s.remindStaff || t.reminders >= 2) return null;
    const base = s.remindStaff * (FACTORS[t.priority] ?? 1);
    return { at: Math.max(t.last_at, t.asked_at) + base * (t.reminders ? 4 : 1), what: "remind" };
  }
  return s.quietClose ? { at: t.last_at + s.quietClose / 2, what: "ask" } : null;
}

/** Set (or cancel) a ticket's check timer for what is due next. */
export async function setCheck(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, s?: TicketSettings): Promise<void> {
  const next = nextCheck(t, s ?? (await core.settings(guild)));
  const ref = { guild, kind: "check", key: String(t.number) };
  if (next) await core.timers.set({ ...ref, when: new Date(next.at) });
  else await core.timers.cancel(ref);
}

/**
 * Every message in the bot's channels. Outside a ticket: one indexed query, then nothing. In one: one update (who wrote
 * last and since when, the first answer, staff who helped), the check timer when the side flips, and a queued AI job
 * for the opener's own words while the AI may answer. Messages addressed to other camel bots (forOtherBot) count as
 * activity too; only the opener's own, not for another bot, go to the AI. It answers nothing itself.
 */
export async function onMessage(event: MessageEvent, ctx: Ctx, core: TicketsCore): Promise<void> {
  const guild = event.guild;
  if (!guild || event.message.fromBot) return;
  const t = await openTicketIn(ctx, guild, event.channel);
  if (!t) return;
  const now = event.at || Date.now(), user = event.user.id;
  const side = user === t.opener_id || t.members.includes(user) ? "member" : "staff";
  const flip = side === "member" ? !waitsOnStaff(t) : waitsOnStaff(t);
  const fields: Partial<Ticket> = { last_side: side, last_at: side === "staff" || flip ? now : t.last_at, ...(flip ? { reminders: 0 } : {}) };
  if (side === "member") {
    fields.last_member_at = now;
    if (t.close_asked_at) Object.assign(fields, { close_asked_at: 0, close_reason: "" });
  } else {
    if (!t.first_reply_at) Object.assign(fields, { first_reply_at: now, first_reply_by: user });
    if (!t.helpers.includes(user)) fields.helpers = [...t.helpers, user];
    if (t.ai_state === "waiting" || t.ai_state === "answering") fields.ai_state = "off";
  }
  const text = user === t.opener_id && !event.message.forOtherBot ? event.message.content.trim() : "";
  let job: { kind: string; data: object } | null = null;
  if (text && (t.ai_state === "" || t.ai_state === "answering")) {
    const s = await core.settings(guild);
    if (s.ai === "off") fields.ai_state = "off";
    else if (t.ai_state === "answering") job = { kind: "answer", data: { n: t.number, text } };
    else job = { kind: "triage", data: { n: t.number, text, answer: true } };
    if (job) fields.ai_state = "waiting";
  }
  await updateTicket(ctx, guild, t.number, fields);
  if (flip || fields.close_asked_at === 0) await setCheck(ctx, core, guild, { ...t, ...fields });
  if (job) await core.queue.add(guild, job.kind, [job.data], "other");
}

/** The check timer: judged by its due time (a preview's early alarm sees what live would), then set for the next. */
export async function checkTimer(timer: Timer, ctx: Ctx, core: TicketsCore): Promise<void> {
  const guild = timer.guild;
  const t = await getTicket(ctx, guild, Number(timer.key));
  if (!t || t.status !== "open") return;
  const s = await core.settings(guild);
  const next = nextCheck(t, s);
  if (!next) return;
  if (next.at > timer.due) return core.timers.set({ guild, kind: "check", key: timer.key, when: new Date(next.at) });
  // camel's shared app has no member-leave events, so the opener is looked up when it matters.
  if (!(await core.member(guild, t.opener_id))) {
    await closeTicket(ctx, core, guild, t, { by: "", reason: fill(TEXT.leftReason, { user: userMention(t.opener_id) }), left: true });
    return;
  }
  if (next.what === "close") {
    await closeTicket(ctx, core, guild, t, { by: "", reason: t.close_reason || fill(TEXT.quietReason, { wait: span(next.at - t.last_at) }) });
    return;
  }
  if (next.what === "ask") await askToClose(ctx, core, guild, t, s, null, timer.due);
  else await remind(ctx, core, guild, t, s);
  await setCheck(ctx, core, guild, t, s);
}

/** The close request: from staff ("Ask them first", with their reason) or for a quiet ticket. */
export async function askToClose(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, s: TicketSettings, staff: string | null, at: number, reason = ""): Promise<void> {
  Object.assign(t, { close_asked_at: at, close_reason: reason });
  await updateTicket(ctx, guild, t.number, { close_asked_at: at, close_reason: reason });
  const values = { opener: userMention(t.opener_id), staff: staff ? userMention(staff) : "", wait: span(s.quietClose / 2), when: timestamp(closesAt(t, s)) };
  await sendIn(ctx, core, guild, t, closeRequest(t.number, fill(staff ? TEXT.askStaff : TEXT.askQuiet, values)));
  await refreshCards(ctx, core, guild, t);
}

/** A reminder that a ticket waits on staff: to its claimer, else to the pinged; under the staff card, else in the ticket. */
async function remind(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, s: TicketSettings): Promise<void> {
  const wait = span(s.remindStaff * (FACTORS[t.priority] ?? 1) * (t.reminders ? 4 : 1));
  t.reminders += 1;
  await updateTicket(ctx, guild, t.number, { reminders: t.reminders });
  const values = { type: typeName(t), number: t.number, wait, people: mentions(t.pinged), staff: t.claimed_by ? userMention(t.claimed_by) : "" };
  const inStaff = t.claimed_by ? fill(TEXT.remindClaimer, values) : { content: fill(TEXT.remindTeam, values), components: [joinClaimRow(t.number)] };
  await notify(ctx, core, guild, t, inStaff, fill(t.claimed_by ? TEXT.remindClaimerIn : TEXT.remindTeamIn, values));
}

/** A closed ticket's window is over: its buttons go, a thread is archived (still locked), a channel deleted. */
export async function afterTimer(timer: Timer, ctx: Ctx, core: TicketsCore): Promise<void> {
  const guild = timer.guild;
  const t = await getTicket(ctx, guild, Number(timer.key));
  if (!t || t.status !== "closed") return;
  const s = await core.settings(guild);
  const over = Math.max(Date.now(), timer.due + 1);
  if (t.closed_message_id) await ctx.discord.edit(t.closed_message_id, closedCard(t, s, over), t.channel_id).catch(() => undefined);
  if (t.staff_message_id) await ctx.discord.edit(t.staff_message_id, staffCard(t, s, { now: over }), t.staff_channel_id).catch(() => undefined);
  try {
    if (t.kind === "thread") await ctx.discord.editThread(t.channel_id, { archived: true, locked: true });
    else await ctx.discord.deleteChannel(t.channel_id, { reason: `Ticket #${t.number} closed` });
  } catch (error) {
    if (!isGone(error)) await core.problem(guild, "delete", `Couldn't ${t.kind === "thread" ? "archive" : "delete"} closed ticket #${t.number}: ${errorText(error)}`);
  }
}

/** Daily: people's words wiped at 90 days, rows at 400; open tickets quiet for a week checked for a deleted thread. */
export async function sweep(run: Sweep, ctx: Ctx, core: TicketsCore): Promise<void> {
  if (!run.daily) return;
  await forgetOld(ctx, run.at, RETENTION);
  for (const quiet of await quietTickets(ctx, run.at - 7 * DAY)) {
    if (core.timeLeft() < 4_000) return;
    const gone = await ctx.discord.getChannel(quiet.channel_id).then(() => false, isGone);
    const t = gone ? await getTicket(ctx, quiet.guild_id, quiet.number) : null;
    if (t) await markGone(ctx, core, quiet.guild_id, t);
  }
}
