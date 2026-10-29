// Closing a ticket (the opener or staff, a quiet or left ticket's timer, another module), then what follows while its
// window lasts: a rating with a comment, Reopen, Get a copy. Closing writes its state first, so a second click finds it
// closed; then the cards, the thread locked (or the channel read-only), the `after` timer, the transcript job, and
// `tickets:closed` on the bus.
import type { CommandEvent, Ctx, InteractionEvent } from "camel-bots";
import { channelMention, fitText, privately, timestamp, userMention } from "../core/index.ts";
import { CLOSED_WINDOW, MAX_REOPENS, TEXT } from "./config.ts";
import type { TicketsCore } from "./settings.ts";
import { info, openTicketIn, updateTicket, type Ticket } from "./store.ts";
import { closedCard, closesAt, fill, inWindow, logCard, mentions, refreshCards, sendIn, typeName } from "./cards.ts";
import { isTicketStaff, notify } from "./staff.ts";
import { askToClose, setCheck } from "./timers.ts";
import { copyFile } from "./transcript.ts";

export interface CloseHow {
  /** Who closed it ("" for the bot: a timer). */
  by: string;
  reason: string;
  /** What another module says came of it ("Delivered"). */
  outcome?: string;
  solvedByAi?: boolean;
  /** The opener left: no rating is asked. */
  left?: boolean;
  /** Answer the event with the closed card (a person closed it in the ticket). */
  reply?: boolean;
}

/** Close a ticket. False when it was closed already (said, when a person asked). */
export async function closeTicket(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, how: CloseHow): Promise<boolean> {
  const fields = {
    status: "closed" as const, closed_by: how.by, closed_at: Date.now(), close_reason: fitText(how.reason, 200), outcome: how.outcome ?? "",
    close_asked_at: 0, ...(how.solvedByAi ? { solved_by_ai: 1 } : {}), ...(how.left ? { rating: -1 } : {}),
  };
  if (!(await updateTicket(ctx, guild, t.number, fields, "open"))) {
    if (how.reply) await ctx.reply(privately(TEXT.alreadyClosed));
    return false;
  }
  Object.assign(t, fields);
  const s = await core.settings(guild);
  const shown = closedCard(t, s);
  t.closed_message_id = (how.reply ? (await ctx.reply(shown)).id : await sendIn(ctx, core, guild, t, shown)) ?? "";
  await updateTicket(ctx, guild, t.number, { closed_message_id: t.closed_message_id });
  // Locked, not archived: the closed card's buttons keep working through the window.
  if (t.kind === "thread") await ctx.discord.editThread(t.channel_id, { locked: true }).catch(error => core.log(`ticket #${t.number}: not locked: ${error}`));
  else for (const user of t.members) await ctx.discord.setPermissions(t.channel_id, { user }, { allow: ["view", "history"], deny: ["send"] }).catch(() => undefined);
  await core.timers.cancel({ guild, kind: "check", key: String(t.number) });
  await core.timers.set({ guild, kind: "after", key: String(t.number), when: new Date(t.closed_at + (t.kind === "channel" ? s.deleteAfter : CLOSED_WINDOW)) });
  await refreshCards(ctx, core, guild, t);
  if (s.transcripts && (s.transcriptChannel || t.staff_message_id)) await core.queue.add(guild, "transcript", [{ n: t.number }], "other");
  await core.emit("tickets:closed", { guild, ticket: info(t), by: how.by, reason: t.close_reason });
  return true;
}

/** Whether someone is the opener or staff for this ticket; others are told `refusal`. */
async function openerOrStaff(event: InteractionEvent | CommandEvent, ctx: Ctx, core: TicketsCore, t: Ticket, refusal: string): Promise<boolean> {
  if (event.user.id === t.opener_id || (await isTicketStaff(ctx, core, event.guild!, event.user.id, t.type))) return true;
  await ctx.reply(privately(refusal));
  return false;
}

/** The Close button's form on the welcome card, and `/ticket close` in a ticket. */
export async function closeByPerson(event: InteractionEvent | CommandEvent, ctx: Ctx, core: TicketsCore, t: Ticket | null): Promise<void> {
  if (!t || t.status !== "open") return void (await ctx.reply(privately(t ? TEXT.alreadyClosed : TEXT.outside)));
  if (!(await openerOrStaff(event, ctx, core, t, TEXT.mayNotClose))) return;
  const reason = event.kind === "command" ? String(event.options.reason ?? "") : event.fields?.reason ?? "";
  await closeTicket(ctx, core, event.guild!, t, { by: event.user.id, reason: reason.trim(), reply: true });
}

export async function closeCommand(event: CommandEvent, ctx: Ctx, core: TicketsCore): Promise<void> {
  await closeByPerson(event, ctx, core, event.guild ? await openTicketIn(ctx, event.guild, event.channel) : null);
}

/** The staff card's Close form: now, or "Ask them first" (the close request). */
export async function staffClose(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  const guild = event.guild!;
  if (!(await isTicketStaff(ctx, core, guild, event.user.id, t.type))) return void (await ctx.reply(privately(TEXT.onlyStaff)));
  if (t.status !== "open") return void (await ctx.reply(privately(TEXT.alreadyClosed)));
  const reason = (event.fields?.reason ?? "").trim();
  if (event.fields?.when === "ask") {
    const s = await core.settings(guild);
    await askToClose(ctx, core, guild, t, s, event.user.id, Date.now(), reason);
    await setCheck(ctx, core, guild, t, s);
    return void (await ctx.reply(privately(fill(TEXT.asked, { when: timestamp(closesAt(t, s)) }))));
  }
  if (await closeTicket(ctx, core, guild, t, { by: event.user.id, reason })) await ctx.reply(privately(TEXT.closedPrivately));
}

/** The AI card's "Yes, close my ticket": the opener only, counted as solved by the AI. */
export async function solvedByAi(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  if (event.user.id !== t.opener_id) return void (await ctx.reply(privately(TEXT.onlyOpener)));
  if (t.status !== "open") return void (await ctx.reply(privately(TEXT.ticketClosed)));
  await closeTicket(ctx, core, event.guild!, t, { by: event.user.id, reason: TEXT.solvedReason, solvedByAi: true, reply: true });
}

/** The close request's buttons: "Yes, close it" (the opener or staff) and "I still need help" (the opener). */
export async function closeRequestClick(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket, done: boolean): Promise<void> {
  const guild = event.guild!;
  if (t.status !== "open") return void (await ctx.reply(privately(TEXT.ticketClosed)));
  if (done) {
    if (!(await openerOrStaff(event, ctx, core, t, TEXT.onlyOpener))) return;
    const reason = t.close_reason || fill(TEXT.saidSorted, { opener: userMention(t.opener_id) });
    await closeTicket(ctx, core, guild, t, { by: event.user.id, reason, reply: true });
    return;
  }
  if (event.user.id !== t.opener_id) return void (await ctx.reply(privately(TEXT.onlyOpener)));
  const fields = { close_asked_at: 0, close_reason: "", last_side: "member" as const, last_at: Date.now(), reminders: 0 };
  Object.assign(t, fields);
  await updateTicket(ctx, guild, t.number, fields);
  await ctx.reply(TEXT.staysOpen);
  await refreshCards(ctx, core, guild, t);
  const people = mentions(t.claimed_by ? [t.claimed_by] : t.pinged);
  const ping = fill(TEXT.needsPerson, { people, type: typeName(t), number: t.number });
  await notify(ctx, core, guild, t, ping, ping, "staff");
  await setCheck(ctx, core, guild, t);
}

/** A star on the closed card (the opener, within the window): saved, thanked, and shown to staff. */
export async function rate(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket, stars_: number, comment?: string): Promise<void> {
  const guild = event.guild!;
  if (event.user.id !== t.opener_id) return void (await ctx.reply(privately(TEXT.onlyOpenerRate)));
  const s = await core.settings(guild);
  if (!inWindow(t, s) || t.rating < 0 || !(stars_ >= 1 && stars_ <= 5)) return void (await ctx.reply(privately(TEXT.closedForGood)));
  Object.assign(t, { rating: stars_, ...(comment !== undefined ? { rating_note: fitText(comment.trim(), 500) } : {}) });
  await updateTicket(ctx, guild, t.number, { rating: t.rating, rating_note: t.rating_note });
  if (event.message) await ctx.discord.edit(event.message.id, closedCard(t, s)).catch(() => undefined);
  await refreshCards(ctx, core, guild, t);
  if (t.transcript_message_id && t.transcript_message_id !== t.staff_message_id && s.transcriptChannel) {
    await ctx.discord.edit(t.transcript_message_id, logCard(t), s.transcriptChannel).catch(() => undefined);
  }
  await core.emit("tickets:rated", { guild, ticket: info(t), stars: t.rating, comment: t.rating_note });
  if (comment !== undefined) await ctx.reply(privately(TEXT.commentSaved));
}

/** Reopen (the opener or staff, within the window, MAX_REOPENS times): back to waiting on staff. */
export async function reopen(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  const guild = event.guild!;
  if (t.status === "open" || !(await openerOrStaff(event, ctx, core, t, TEXT.onlyStaff))) return;
  const s = await core.settings(guild);
  if (!inWindow(t, s)) return void (await ctx.reply(privately(TEXT.closedForGood)));
  if (t.reopens >= MAX_REOPENS) return void (await ctx.reply(privately(TEXT.noMoreReopens)));
  const before = { ...t };
  const now = Date.now();
  const fields = {
    status: "open" as const, closed_at: 0, closed_by: "", close_reason: "", outcome: "", reopens: t.reopens + 1, closed_message_id: "",
    last_side: "member" as const, last_at: now, asked_at: now, reminders: 0, close_asked_at: 0,
  };
  if (!(await updateTicket(ctx, guild, t.number, fields, "closed"))) return;
  Object.assign(t, fields);
  if (t.kind === "thread") await ctx.discord.editThread(t.channel_id, { archived: false, locked: false }).catch(() => undefined);
  else for (const user of t.members) await ctx.discord.setPermissions(t.channel_id, { user }, { allow: ["view", "send", "history", "attach", "embed"] }).catch(() => undefined);
  await core.timers.cancel({ guild, kind: "after", key: String(t.number) });
  if (before.closed_message_id) await ctx.discord.edit(before.closed_message_id, closedCard(before, s, Infinity), t.channel_id).catch(() => undefined);
  const line = fill(TEXT.reopened, { user: userMention(event.user.id) });
  if (event.channel === t.channel_id) await ctx.reply(line);
  else await sendIn(ctx, core, guild, t, line).then(() => ctx.reply(privately(fill(TEXT.reopenedPrivately, { channel: channelMention(t.channel_id) }))));
  await refreshCards(ctx, core, guild, t);
  const ping = fill(TEXT.reopenedPing, { people: mentions(t.claimed_by ? [t.claimed_by] : t.pinged), type: typeName(t), number: t.number, user: userMention(event.user.id) });
  await notify(ctx, core, guild, t, ping, ping, "staff");
  await setCheck(ctx, core, guild, t, s);
}

/** Get a copy: the opener, people added, or staff, once a minute: the transcript without staff notes, privately. */
export async function getCopy(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  const guild = event.guild!, user = event.user.id;
  if (user !== t.opener_id && !t.members.includes(user) && !(await isTicketStaff(ctx, core, guild, user, t.type))) {
    return void (await ctx.reply(privately(TEXT.onlyStaff)));
  }
  const wait = await core.cooldown(guild, user, "copy", 60_000);
  if (wait) return void (await ctx.reply(privately(fill(TEXT.copyWait, { when: timestamp(Date.now() + wait) }))));
  const file = await copyFile(ctx, core, guild, t);
  await ctx.reply(file ? { content: TEXT.copyHere, files: [file], ephemeral: true } : privately(TEXT.copyGone));
}
