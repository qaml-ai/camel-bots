// An event's life after it's posted (events.md §5.4.3): one timer at a time, for its next step (r1 and r2, the pings
// before it; start; end). The handler runs only when the event still waits on that step, and sets the next step
// before acting. The end posts a weekly event's next card. Card edits go through edit(), which stops when the card is
// gone and tells the host once. Nothing here fails the event when Discord says no.
import type { Ctx } from "camel-bots";
import { channelMention, errorText, nextRepeat, timestamp, type Timer } from "../core/index.ts";
import { classifyRefusal } from "../core/post.ts";
import { REMINDER_LATE, TEXT } from "./config.ts";
import { REMINDER_TIMES, type EventsCore } from "./settings.ts";
import { deleteEvent, getEvent, insertEvent, patchEvent, ruleOf, rsvps, type EventRow, type Rsvp } from "./store.ts";
import { alertHost, button, checkChannel, checkLine, eventCard, jump, mentionLines, passes, row, say } from "./views.ts";

/** Set an event's timer for its next step still ahead (after `after`): its reminder pings, the start, the end. */
export async function arm(ctx: Ctx, core: EventsCore, event: EventRow, after = Date.now()): Promise<void> {
  const steps: Array<[string, number]> = [...(REMINDER_TIMES[event.remind] ?? []).map((ms, index): [string, number] => [`r${index + 1}`, event.starts_at - ms]), ["start", event.starts_at], ["end", event.ends_at]];
  // A cancelled one waits only for its end (a weekly one's next card still posts on time); a live one only for its end.
  const [step, at] = steps.find(([name, time]) => time > after && (event.state === "scheduled" || name === "end")) ?? ["end", after];
  await patchEvent(ctx, event.guild_id, event.id, { next_step: step, next_at: at });
  await core.timers.set({ guild: event.guild_id, kind: "event", key: String(event.id), when: new Date(at), data: { step, at } });
}

/** An event's timer: `<id>` (its next step), `<id>:ping` (a reminder ping tried again), `<id>:card` (an edit tried again). */
export async function eventTimer(ctx: Ctx, core: EventsCore, timer: Timer): Promise<void> {
  const event = await getEvent(ctx, timer.guild, parseInt(timer.key, 10));
  if (!event) return;
  const { step, at, busy = 0 } = (timer.data ?? {}) as { step?: string; at?: number; busy?: number };
  if (timer.key.endsWith(":card")) return edit(ctx, core, event);
  if (timer.key.endsWith(":ping")) return remindGoing(ctx, core, event, busy);
  if (event.next_step !== step || event.next_at !== at) return;
  if (step === "end") return endEvent(ctx, core, event, busy);
  if (step === "start") {
    event.state = "live";
    await patchEvent(ctx, event.guild_id, event.id, { state: "live" });
  }
  await arm(ctx, core, event, at);
  if (step !== "start") return remindGoing(ctx, core, event, 0);
  await edit(ctx, core, event);
  const going = (await rsvps(ctx, event.guild_id, event.id)).filter(person => person.status === "going").map(person => person.user_id);
  await core.emit("events:started", { guild: event.guild_id, event: event.id, title: event.title, going });
}

/** The ping before an event to those going. After the start (the bot was down) it says so, up to 15 minutes in; later, skipped. */
async function remindGoing(ctx: Ctx, core: EventsCore, event: EventRow, busy: number): Promise<void> {
  if (event.state === "cancelled" || event.state === "ended" || Date.now() > event.starts_at + REMINDER_LATE) return;
  const header = say(Date.now() >= event.starts_at ? TEXT.started : TEXT.reminder, { title: event.title, when: timestamp(event.starts_at, "R") });
  if ((await pingGoing(ctx, core, event, header)) === "busy" && busy < 5) {
    await core.timers.set({ guild: event.guild_id, kind: "event", key: `${event.id}:ping`, when: 60_000, data: { busy: busy + 1 } });
  }
}

/** A message to those going (the reminder, moved, cancelled, the host's): 80 mentions a message, 5 messages at most. A refusal tells the host. */
export async function pingGoing(ctx: Ctx, core: EventsCore, event: EventRow, header: string): Promise<"ok" | "busy" | "refused"> {
  const going = (await rsvps(ctx, event.guild_id, event.id)).filter(person => person.status === "going").map(person => person.user_id);
  const [first = "", ...rest] = mentionLines(going);
  for (const line of [`${header}${first ? `\n${first}` : ""}`, ...rest]) {
    const sent = await core.post({ guild: event.guild_id, channel: event.channel_id, purpose: `event-${event.id}` }, line);
    if (sent.ok) continue;
    if (sent.problem === "busy") return "busy";
    await alertHost(ctx, core, event, TEXT.pingFailed, sent.problem);
    return "refused";
  }
  return "ok";
}

/** The end: the card says so, and a weekly event posts next week's card (nobody signed up yet) in the same channel. */
async function endEvent(ctx: Ctx, core: EventsCore, event: EventRow, busy: number): Promise<void> {
  const rule = ruleOf(event);
  if (rule && !event.next_id) {
    let starts = nextRepeat(rule, event.starts_at, event.zone);
    while (starts <= Date.now()) starts = nextRepeat(rule, starts, event.zone);
    const { guild_id: _guild, id: _id, ...copy } = event;
    const next = await insertEvent(ctx, event.guild_id, {
      ...copy, message_id: null, starts_at: starts, ends_at: starts + (event.ends_at - event.starts_at), state: "scheduled", card_gone: 0, next_id: null, next_step: null, next_at: null, created_at: Date.now(), updated_at: Date.now(),
    });
    const posted = await postNext(ctx, core, (await getEvent(ctx, event.guild_id, next))!);
    if (posted === "busy" && busy < 5) {
      // Discord said wait: no next card yet, and the end runs again in a minute.
      await deleteEvent(ctx, event.guild_id, next);
      return void (await core.timers.set({ guild: event.guild_id, kind: "event", key: String(event.id), when: 60_000, data: { step: "end", at: event.next_at, busy: busy + 1 } }));
    }
    event.next_id = next;
  }
  const state = event.state === "cancelled" ? "cancelled" : "ended";
  await patchEvent(ctx, event.guild_id, event.id, { state, next_step: null, next_at: null, next_id: event.next_id });
  if (state === "ended") await edit(ctx, core, { ...event, state });
}

/** Post a weekly event's next card and arm it. Refused: it waits paused, and the host is told (Resume, or /settings' Recheck). */
async function postNext(ctx: Ctx, core: EventsCore, event: EventRow): Promise<"ok" | "busy" | "refused"> {
  const { pingRole } = await core.settings(event.guild_id);
  const sent = await core.post({ guild: event.guild_id, channel: event.channel_id, purpose: `event-${event.id}` }, eventCard(event, [], { role: event.ping_role ? pingRole : null }));
  if (sent.ok) {
    const posted: EventRow = { ...event, message_id: sent.id, state: "scheduled" };
    await patchEvent(ctx, event.guild_id, event.id, { message_id: sent.id, state: "scheduled" });
    await arm(ctx, core, posted);
    return "ok";
  }
  if (sent.problem === "busy") return "busy";
  await patchEvent(ctx, event.guild_id, event.id, { state: "paused" });
  await alertHost(ctx, core, event, TEXT.seriesPaused, sent.problem, [row(button(`events:h:${event.id}:resume`, TEXT.resume, "primary"))]);
  return "refused";
}

/** Resume a paused series (the host's Resume, /settings' Recheck): its card posted once the channel works. What to say. */
export async function resumeEvent(ctx: Ctx, core: EventsCore, guild: string, id: number): Promise<string> {
  const event = await getEvent(ctx, guild, id);
  if (event?.state !== "paused") return "";
  const check = await checkChannel(ctx, guild, event.channel_id, true);
  if (!passes(check)) return checkLine(check, event.channel_id);
  const rule = ruleOf(event);
  if (rule && event.starts_at <= Date.now()) {
    // Its week went by while paused: the next one still ahead.
    const length = event.ends_at - event.starts_at;
    event.starts_at = nextRepeat(rule, Date.now(), event.zone);
    event.ends_at = event.starts_at + length;
    await patchEvent(ctx, guild, id, { starts_at: event.starts_at, ends_at: event.ends_at });
  }
  if ((await postNext(ctx, core, event)) !== "ok") return TEXT.reasons.other!;
  const posted = (await getEvent(ctx, guild, id))!;
  return say(TEXT.eventUp, { id, channel: channelMention(posted.channel_id), link: jump(guild, posted.channel_id, posted.message_id!) });
}

/**
 * Edit the public card, through the click when there is one (`via`: the clicked message). A card someone deleted (or
 * lost with its channel) stops being edited, and the host is told once, with Post the card again; busy tries a minute later.
 */
export async function edit(ctx: Ctx, core: EventsCore, event: EventRow, people?: readonly Rsvp[], via?: string): Promise<void> {
  if (!event.message_id || event.card_gone) return;
  const next = event.next_id ? await getEvent(ctx, event.guild_id, event.next_id) : null;
  const card = eventCard(event, people ?? (await rsvps(ctx, event.guild_id, event.id)), { next: next?.message_id ? { at: next.starts_at, link: jump(event.guild_id, next.channel_id, next.message_id) } : null });
  try {
    await (via ? ctx.discord.edit(via, card) : ctx.discord.edit(event.message_id, card, event.channel_id));
  } catch (error) {
    const said = errorText(error), kind = classifyRefusal(said);
    if (kind === "busy") return void (await core.timers.set({ guild: event.guild_id, kind: "event", key: `${event.id}:card`, when: 60_000 }));
    if (!/10008|Unknown Message/.test(said) && !["not_added", "no_access", "gone"].includes(kind)) return core.log(`event #${event.id}: its card's edit failed: ${said}`);
    await patchEvent(ctx, event.guild_id, event.id, { card_gone: 1 });
    await alertHost(ctx, core, event, TEXT.cardGone, "", [row(button(`events:h:${event.id}:repost`, TEXT.postCardAgain, "primary"))]);
  }
}
