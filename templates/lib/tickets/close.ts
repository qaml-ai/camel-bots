// Closing a ticket (the opener or staff, a quiet or left ticket's timer, another module), then what follows while its
// window lasts: a rating with a comment, Reopen, Get a copy. Closing writes its state first, so a second click finds it
// closed; then the cards, the thread locked (or the channel read-only), the `after` timer, the transcript job, and
// `tickets:closed` on the bus. Who may press each button is index.ts's ACTIONS table; the plain functions here (closeNow,
// askToCloseTicket, reopenTicket), which the page shares, check it again themselves.
import type { CommandEvent, Ctx, InteractionEvent } from "camel-bots";
import { card, channelMention, fitText, privately, timestamp, userMention, type Timer } from "../core/index.ts";
import { CLOSED_WINDOW, MAX_REOPENS, TEXT } from "./config.ts";
import type { TicketsCore } from "./settings.ts";
import { getTicket, info, save, ticketIn, type Ticket } from "./store.ts";
import { closedCard, closesAt, fill, inWindow, logCard, named, orNull, quietly, refreshCards, sendIn, tell, typeName } from "./cards.ts";
import { notify, notifyAfter, refuse, saying, staffNow, staffTicket, ticketLine, type Actor, type Again, type Result, type TicketWho } from "./staff.ts";
import { askToClose, setCheck } from "./timers.ts";
import { copyFile } from "./transcript.ts";

type Action = (event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket, arg?: string) => Promise<void>;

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
export async function closeTicket(ctx: Ctx, core: TicketsCore, t: Ticket, how: CloseHow): Promise<boolean> {
  const closed = await save(ctx, t, {
    status: "closed", closed_by: how.by, closed_at: Date.now(), close_reason: fitText(how.reason, 200), outcome: how.outcome ?? "", close_asked_at: 0,
    solved_by_ai: how.solvedByAi ? 1 : t.solved_by_ai, rating: how.left ? -1 : t.rating,
    // Closed from inside the ticket: whoever did it is there, so the closed card may name them.
    extra: { ...t.extra, closedHere: how.reply || undefined },
  }, "open");
  if (!closed) return how.reply ? tell(ctx, TEXT.alreadyClosed).then(() => false) : false;
  const guild = t.guild_id, s = await core.settings(guild), shown = closedCard(t, s);
  await save(ctx, t, { closed_message_id: (how.reply ? (await ctx.reply(shown)).id : await sendIn(ctx, core, t, shown)) ?? "" });
  // The closed card is posted: from here a busy Discord must not throw, so the lock is tried again in a minute (the only throw is a busy one).
  await lockClosed(ctx, t).catch(() => core.timers.set({ guild, kind: "again", key: `${t.number}:lock`, when: 60_000, data: { do: "lock" } satisfies Again }));
  await core.timers.cancel({ guild, kind: "check", key: String(t.number) });
  await core.timers.set({ guild, kind: "after", key: String(t.number), when: new Date(t.closed_at + (t.kind === "channel" ? s.deleteAfter : CLOSED_WINDOW)) });
  await refreshCards(ctx, core, t);
  if (s.transcripts && (s.transcriptChannel || t.staff_message_id)) await core.queue.add(guild, "transcript", [{ n: t.number }], "other");
  await core.emit("tickets:closed", { guild, ticket: info(t), by: how.by, reason: t.close_reason });
  return true;
}

/** Locked, not archived (a channel read-only for its members): the closed card's buttons keep working through the window. Only a busy Discord throws. */
async function lockClosed(ctx: Ctx, t: Ticket): Promise<void> {
  if (t.kind === "thread") await ctx.discord.editThread(t.channel_id, { locked: true }).catch(orNull);
  else for (const user of t.members) await ctx.discord.setPermissions(t.channel_id, { user }, { allow: ["view", "history"], deny: ["send"] }).catch(orNull);
}

/** The `again` timer: what couldn't be said or done when Discord was busy (`notifyAfter` and `sayAfter` in staff.ts, the lock on close, a close asked on the bus). */
export async function againTimer(timer: Timer, ctx: Ctx, core: TicketsCore): Promise<void> {
  const t = await getTicket(ctx, timer.guild, Number(timer.key.split(":")[0])), again = timer.data as Again | null;
  if (!t || !again) return;
  if (again.do === "lock") {
    if (t.status === "closed") await lockClosed(ctx, t);
  } else if (again.do === "close") {
    if (t.status === "open") await closeTicket(ctx, core, t, { by: again.user ?? "", reason: again.reason ?? "", outcome: again.outcome });
  } else if (again.do === "helping" || again.do === "movedLine") {
    const line = ticketLine(t, again);
    if (line) await sendIn(ctx, core, t, line);
  } else if (t.status === "open") await notify(ctx, core, t, saying(t, again), { claimer: again.do !== "moved" });
}

/** The welcome card's Close form. */
export const closeForm: Action = async (event, ctx, core, t) => {
  await closeTicket(ctx, core, t, { by: event.user.id, reason: (event.fields?.reason ?? "").trim(), reply: true });
};

/** `/ticket close [reason]` in a ticket: the opener or staff. */
export async function closeCommand(event: CommandEvent, ctx: Ctx, core: TicketsCore): Promise<void> {
  const t = event.guild ? await ticketIn(ctx, event.guild, event.channel, true) : null;
  if (!t) return tell(ctx, TEXT.outside);
  if (event.user.id !== t.opener_id) {
    const may = await staffNow(ctx, core, t.guild_id, event.user.id, t.type);
    if (may !== "yes") return tell(ctx, may === "timedOut" ? TEXT.timedOutStaff : TEXT.mayNotClose);
  }
  await closeTicket(ctx, core, t, { by: event.user.id, reason: String(event.options.reason ?? "").trim(), reply: true });
}

/**
 * Close from staff's card (staff only) or the page, where the opener may close their own ticket as `/ticket close` and
 * the welcome card let them (`who` "openerOrStaff"). The welcome card still closes with its own reply.
 */
export async function closeNow(ctx: Ctx, core: TicketsCore, guild: string, actor: Actor, number: number, reason: string, who: TicketWho = "staff"): Promise<Result> {
  const checked = await staffTicket(ctx, core, guild, actor.id, number, "open", "onlyStaff", who);
  if (!checked.ok) return checked;
  return await closeTicket(ctx, core, checked.t, { by: actor.id, reason })
    ? { ok: true, said: "closed", text: TEXT.closedPrivately } : refuse("state", "alreadyClosed", "");
}

export async function askToCloseTicket(ctx: Ctx, core: TicketsCore, guild: string, actor: Actor, number: number, reason: string): Promise<Result<{ at: number }>> {
  const checked = await staffTicket(ctx, core, guild, actor.id, number, "open", "onlyStaff");
  if (!checked.ok) return checked;
  const t = checked.t, s = await core.settings(guild);
  await askToClose(ctx, core, t, s, actor.id, Date.now(), reason);
  await setCheck(ctx, core, t, s);
  const at = closesAt(t, s);
  return { ok: true, said: "asked", text: fill(TEXT.asked, { when: timestamp(at) }), at };
}

/**
 * The staff card's Close form: now, or "Ask them first" (the close request). A ticket closed already is said as one,
 * whether it was closed before the press read it ("closed") or by another press in between ("alreadyClosed", no text).
 */
export const staffClose: Action = async (event, ctx, core, t) => {
  const reason = (event.fields?.reason ?? "").trim();
  const result = await (event.fields?.when === "ask" ? askToCloseTicket : closeNow)(ctx, core, event.guild!, event.user, t.number, reason);
  const closed = !result.ok && result.why === "state" && (result.said === "closed" || result.said === "alreadyClosed");
  if (closed || result.text) await tell(ctx, closed ? TEXT.alreadyClosed : result.text);
};

/** The AI card's "Yes, close my ticket" (the opener): counted as solved by the AI. */
export const solvedByAi: Action = async (event, ctx, core, t) => {
  await closeTicket(ctx, core, t, { by: event.user.id, reason: TEXT.solvedReason, solvedByAi: true, reply: true });
};

/** The close request's "Yes, close it": with the staff member's reason, else the member's word (staff pressing it say nothing for them). */
export const closeYes: Action = async (event, ctx, core, t) => {
  const word = event.user.id === t.opener_id ? fill(TEXT.saidSorted, { opener: t.opener_name }) : "";
  await closeTicket(ctx, core, t, { by: event.user.id, reason: t.close_reason || word, reply: true });
};

/**
 * "I still need help": the request is off, it waits on staff again, and they're pinged once, when the request ends. The
 * request's card loses its buttons, so a second press (or one on an older request) pings nobody.
 */
export const stillNeed: Action = async (event, ctx, core, t) => {
  const asked = await save(ctx, t, { close_asked_at: 0, close_reason: "", last_side: "member", last_at: Date.now(), reminders: 0 }, "asked");
  if (asked) {
    // Staff first: a busy Discord then undoes the save and leaves the card as it was, for the next press.
    await notify(ctx, core, t, here => fill(TEXT.needsPerson, { people: here.people, type: typeName(t), number: t.number }), { claimer: true });
    await setCheck(ctx, core, t);
    await refreshCards(ctx, core, t);
  }
  // Last, and never thrown (staff are pinged by now): the card loses its buttons.
  const stays = card({ text: TEXT.staysOpen });
  await quietly(event.message ? ctx.discord.edit(event.message.id, stays) : ctx.reply(stays));
};

/** A star on the closed card, or its comment form (`comment`): saved, thanked, and shown to staff. */
export async function rate(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket, stars: number, comment?: string): Promise<void> {
  const s = await core.settings(t.guild_id);
  if (!inWindow(t, s) || t.rating < 0 || !(stars >= 1 && stars <= 5)) return tell(ctx, TEXT.closedForGood);
  await save(ctx, t, { rating: stars, rating_note: comment === undefined ? t.rating_note : fitText(comment.trim(), 500) });
  if (event.message) await ctx.discord.edit(event.message.id, closedCard(t, s)).catch(() => undefined);
  await refreshCards(ctx, core, t);
  const log = t.transcript_message_id !== t.staff_message_id && s.transcriptChannel;
  if (t.transcript_message_id && log) await ctx.discord.edit(t.transcript_message_id, logCard(t), log).catch(() => undefined);
  await core.emit("tickets:rated", { guild: t.guild_id, ticket: info(t), stars: t.rating, comment: t.rating_note });
  if (comment !== undefined) await tell(ctx, TEXT.commentSaved);
}

/** Reopen (the opener or staff, within the window, MAX_REOPENS times): it waits on staff again. */
export async function reopenTicket(ctx: Ctx, core: TicketsCore, guild: string, actor: Actor, number: number, from: string | null,
  answer?: (text: string, privateAnswer: boolean) => Promise<void>): Promise<Result> {
  const checked = await staffTicket(ctx, core, guild, actor.id, number, "closed", "onlyStaff", "openerOrStaff");
  if (!checked.ok) return checked;
  const t = checked.t;
  const s = await core.settings(t.guild_id);
  if (!inWindow(t, s)) return refuse("state", "closedForGood", TEXT.closedForGood);
  if (t.extra.gone) return refuse("state", "noReopenGone", TEXT.noReopenGone);
  if (t.reopens >= MAX_REOPENS) return refuse("state", "noMoreReopens", TEXT.noMoreReopens);
  const before = { ...t }, now = Date.now();
  const opened = await save(ctx, t, {
    status: "open", closed_at: 0, closed_by: "", close_reason: "", outcome: "", reopens: t.reopens + 1, closed_message_id: "",
    last_side: "member", last_at: now, reminders: 0, ai_state: "off",
  }, "closed");
  if (!opened) return refuse("state", "open", "");
  // The unlock is the first change in Discord: a busy one throws (core undoes the save, the ticket stays closed as it was),
  // and from here on nothing may throw busy.
  if (t.kind === "thread") await ctx.discord.editThread(t.channel_id, { archived: false, locked: false }).catch(orNull);
  else for (const user of t.members) await ctx.discord.setPermissions(t.channel_id, { user }, { allow: ["view", "send", "history", "attach", "embed"] }).catch(orNull);
  await core.timers.cancel({ guild: t.guild_id, kind: "after", key: String(t.number) });
  if (before.closed_message_id) await quietly(ctx.discord.edit(before.closed_message_id, closedCard(before, s, Infinity), t.channel_id));
  const line = fill(TEXT.reopened, { user: from === t.channel_id ? userMention(actor.id) : named(t, actor.id) });
  let text = "";
  if (from === t.channel_id && answer) await answer(line, false);
  else if (await sendIn(ctx, core, t, line).catch(() => null)) {
    if (from !== null) {
      text = fill(TEXT.reopenedPrivately, { channel: channelMention(t.channel_id) });
      if (answer) await answer(text, true);
    }
  }
  await refreshCards(ctx, core, t);
  await notifyAfter(ctx, core, t, { do: "reopened", user: actor.id });
  await setCheck(ctx, core, t, s);
  return { ok: true, said: text ? "reopenedPrivately" : "reopened", text };
}

/** Card replies stay at their original point, before the cards, ping and timer. A page supplies no reply. */
export const reopen: Action = async (event, ctx, core, t) => {
  const result = await reopenTicket(ctx, core, event.guild!, event.user, t.number, event.channel, async (text, privateAnswer) => {
    if (privateAnswer) await tell(ctx, text);
    else await quietly(ctx.reply(text));
  });
  if (!result.ok && result.text) await tell(ctx, result.text);
};

/** Get a copy (the opener, people added, or staff), once a minute: the transcript without staff notes, privately. */
export const getCopy: Action = async (event, ctx, core, t) => {
  const wait = await core.cooldown(t.guild_id, event.user.id, "copy", 60_000);
  if (wait) return tell(ctx, fill(TEXT.copyWait, { when: timestamp(Date.now() + wait) }));
  const file = await copyFile(ctx, core, t);
  await ctx.reply(file ? { content: TEXT.copyHere, files: [file], ephemeral: true } : privately(TEXT.copyGone));
};
