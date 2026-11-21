// An event's life after it's posted (events.md §5.4.3): one timer at a time, for its next step (r1 and r2, the pings
// before it; start; end). The handler runs only when the event still waits on that step, and sets the next step
// before acting. The end posts a weekly event's next card. Card edits go through edit(), which stops when the card is
// gone and tells the host once. Nothing here fails the event when Discord says no.
import type { Ctx, Message } from "camel-bots";
import { channelMention, errorText, isBusy, nextRepeat, timestamp, type Job, type Timer } from "../core/index.ts";
import { classifyRefusal } from "../core/post.ts";
import { REMINDER_LATE, TEXT } from "./config.ts";
import { pingRoleOf, REMINDER_TIMES, type EventsCore } from "./settings.ts";
import { deleteEvent, getEvent, insertEvent, patchEvent, ruleOf, rsvps, type EventRow, type Rsvp } from "./store.ts";
import { alertHost, button, checkChannel, checkLine, eventCard, jump, passes, postTo, row, say } from "./views.ts";

/** Set an event's timer for its next step still ahead (after `after`): its reminder pings, the start, the end. */
export async function arm(ctx: Ctx, core: EventsCore, event: EventRow, after = Date.now()): Promise<void> {
  const steps: Array<[string, number]> = [...(REMINDER_TIMES[event.remind] ?? []).map((ms, index): [string, number] => [`r${index + 1}`, event.starts_at - ms]), ["start", event.starts_at], ["end", event.ends_at]];
  // A cancelled one waits only for its end (a weekly one's next card still posts on time); a live one only for its end.
  const [step, at] = steps.find(([name, time]) => time > after && (event.state === "scheduled" || name === "end")) ?? ["end", after];
  await patchEvent(ctx, event.guild_id, event.id, { next_step: step, next_at: at });
  await core.timers.set({ guild: event.guild_id, kind: "event", key: String(event.id), when: new Date(at), data: { step, at } });
}

/** An event's timer: `<id>` (its next step), `<id>:card` (an edit tried again). */
export async function eventTimer(ctx: Ctx, core: EventsCore, timer: Timer): Promise<void> {
  const event = await getEvent(ctx, timer.guild, parseInt(timer.key, 10));
  if (!event) return;
  const { step, at, busy = 0 } = (timer.data ?? {}) as { step?: string; at?: number; busy?: number };
  if (timer.key.endsWith(":card")) return edit(ctx, core, event);
  if (event.next_step !== step || event.next_at !== at) return;
  if (step !== "end" && event.state === "cancelled") return arm(ctx, core, event, at);
  if (step === "end") return endEvent(ctx, core, event, busy);
  if (step === "start") {
    event.state = "live";
    await patchEvent(ctx, event.guild_id, event.id, { state: "live" });
  }
  await arm(ctx, core, event, at);
  if (step !== "start") return remindGoing(ctx, core, event);
  await edit(ctx, core, event);
  const going = (await rsvps(ctx, event.guild_id, event.id)).filter(person => person.status === "going").map(person => person.user_id);
  await core.emit("events:started", { guild: event.guild_id, event: event.id, title: event.title, going });
}

/** The ping before an event to those going. After the start (the bot was down) it says so, up to 15 minutes in; later, skipped. */
async function remindGoing(ctx: Ctx, core: EventsCore, event: EventRow): Promise<void> {
  if (event.state === "cancelled" || event.state === "ended" || Date.now() > event.starts_at + REMINDER_LATE) return;
  const header = say(Date.now() >= event.starts_at ? TEXT.started : TEXT.reminder, { title: event.title, when: timestamp(event.starts_at, "R") });
  await pingGoing(ctx, core, event, header);
}

/** Pings are queued separately from the words: 80 people a message, with a saved cursor for big events. */
export async function pingGoing(ctx: Ctx, core: EventsCore, event: EventRow, header: string, all = false): Promise<void> {
  await core.queue.add(event.guild_id, "ping", [{ id: event.id, header, after: null, left: all ? null : 400 }], "send");
}

/** One queued message, or one page of a ping. Busy leaves this job waiting without resending earlier pages. */
export async function eventJob(job: Job, ctx: Ctx, core: EventsCore): Promise<void> {
  const data = job.data as unknown as { id: number; header: string; after: string | null; left: number | null; message?: Message; channel?: string };
  const event = await getEvent(ctx, job.guild, data.id);
  if (!event) return;
  const send = async (message: Message) => {
    const sent = await postTo(core, { guild: job.guild, channel: data.channel ?? event.channel_id, purpose: job.kind === "alert" ? "staff-alerts" : `event-${event.id}` }, message);
    if (!sent.ok && sent.problem === "busy") throw new Error(`slow down: ${sent.text}`);
    if (!sent.ok && job.kind !== "alert") await alertHost(ctx, core, event, TEXT.pingFailed, sent.problem);
    return sent.ok;
  };
  if (job.kind === "repost") { if (event.card_gone) await repostEvent(ctx, core, event, true); return; }
  if (data.message) { await send(data.message); return; }
  if (data.after === null) {
    if (await send(data.header)) await core.queue.add(job.guild, "ping", [{ ...data, after: "" }], "send");
    return;
  }
  if (data.left === 0) {
    const [{ n } = { n: 0 }] = await ctx.sql.query<{ n: number }>("select count(*) as n from events_rsvps where guild_id = ? and event_id = ? and status = 'going' and user_id > ?", job.guild, event.id, data.after);
    if (n) await send(say(TEXT.moreGoing, { count: n }));
    return;
  }
  const people = await ctx.sql.query<{ user_id: string }>("select user_id from events_rsvps where guild_id = ? and event_id = ? and status = 'going' and user_id > ? order by user_id limit 80", job.guild, event.id, data.after);
  if (!people.length || !(await send(people.map(person => `<@${person.user_id}>`).join(" ")))) return;
  if (people.length === 80) await core.queue.add(job.guild, "ping", [{ ...data, after: people[79]!.user_id, left: data.left === null ? null : data.left - 80 }], "send");
}

/** The end: the card says so, and a weekly event posts next week's card (nobody signed up yet) in the same channel. */
async function endEvent(ctx: Ctx, core: EventsCore, event: EventRow, busy: number): Promise<void> {
  const rule = ruleOf(event);
  if (rule && !event.next_id) {
    const zone = event.series_zone ?? event.zone;
    const starts = nextRepeat(rule, Math.max(event.series_at ?? event.starts_at, event.starts_at, Date.now()), zone);
    const { guild_id: _guild, id: _id, ...copy } = event;
    const next = await insertEvent(ctx, event.guild_id, {
      ...copy, message_id: null, series_at: null, series_zone: null, series_len: null, zone, starts_at: starts, ends_at: starts + (event.series_len ?? event.ends_at - event.starts_at), state: "scheduled", card_gone: 0, next_id: null, next_step: null, next_at: null, created_at: Date.now(), updated_at: Date.now(),
    });
    const posted = await postNext(ctx, core, (await getEvent(ctx, event.guild_id, next))!);
    if (posted === "busy") {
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
async function postNext(ctx: Ctx, core: EventsCore, event: EventRow): Promise<string> {
  const pingRole = pingRoleOf(await core.settings(event.guild_id));
  const sent = await postTo(core, { guild: event.guild_id, channel: event.channel_id, purpose: `event-${event.id}` }, eventCard(event, [], { role: event.ping_role ? pingRole : null }));
  if (sent.ok) {
    const posted: EventRow = { ...event, message_id: sent.id, state: "scheduled" };
    await patchEvent(ctx, event.guild_id, event.id, { message_id: sent.id, state: "scheduled" });
    await arm(ctx, core, posted);
    return "ok";
  }
  if (sent.problem === "busy") return "busy";
  await patchEvent(ctx, event.guild_id, event.id, { state: "paused" });
  await alertHost(ctx, core, event, TEXT.seriesPaused, sent.problem, [row(button(`events:h:${event.id}:resume`, TEXT.resume, "primary"))]);
  return sent.problem;
}

/** Resume a paused series (the host's Resume, /settings' Recheck): its card posted once the channel works. What to say. */
export async function resumeEvent(ctx: Ctx, core: EventsCore, guild: string, id: number): Promise<string> {
  const event = await getEvent(ctx, guild, id);
  if (event?.state !== "paused") return "";
  const check = await checkChannel(ctx, core, guild, event.channel_id, true);
  if (!passes(check)) {
    if (check === "busy") await core.timers.set({ guild, kind: "resume", key: String(id), when: 60_000 });
    return checkLine(check, event.channel_id, TEXT.checkRetry);
  }
  const rule = ruleOf(event);
  if (rule && event.starts_at <= Date.now()) {
    // Its week went by while paused: the next one still ahead.
    const length = event.ends_at - event.starts_at;
    event.starts_at = nextRepeat(rule, Date.now(), event.zone);
    event.ends_at = event.starts_at + length;
    await patchEvent(ctx, guild, id, { starts_at: event.starts_at, ends_at: event.ends_at });
  }
  await core.problem(guild, `event-${id}`, null);
  const result = await postNext(ctx, core, event);
  if (result === "busy") {
    await core.timers.set({ guild, kind: "resume", key: String(id), when: 60_000 });
    return TEXT.busyLater;
  }
  if (result !== "ok") return TEXT.reasons[result] ?? TEXT.reasons.other!;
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
    const said = errorText(error), kind = isBusy(error) ? "busy" : classifyRefusal(said);
    if (kind === "busy") return void (await core.timers.set({ guild: event.guild_id, kind: "event", key: `${event.id}:card`, when: 60_000 }));
    if (!/10008|Unknown Message/.test(said) && !["not_added", "no_access", "gone"].includes(kind)) return core.log(`event #${event.id}: its card's edit failed: ${said}`);
    await patchEvent(ctx, event.guild_id, event.id, { card_gone: 1 });
    await alertHost(ctx, core, event, TEXT.cardGone, "", [row(button(`events:h:${event.id}:repost`, TEXT.postCardAgain, "primary"))]);
  }
}

/** Put back a missing card, using names so nobody is pinged again. */
export async function repostEvent(ctx: Ctx, core: EventsCore, event: EventRow, queued = false): Promise<string> {
  const sent = await postTo(core, { guild: event.guild_id, channel: event.channel_id, purpose: `event-${event.id}` }, eventCard(event, await rsvps(ctx, event.guild_id, event.id), { mentions: false }));
  if (!sent.ok) {
    if (sent.problem === "busy") {
      if (queued) throw new Error(`slow down: ${sent.text}`);
      await core.queue.add(event.guild_id, "repost", [{ id: event.id }], "send");
      // This event's own wait: the page refuses a second press for it (and for no other card) while the repost is queued.
      await core.cooldown(event.guild_id, String(event.id), "repost", 60_000);
      return TEXT.busyLater;
    }
    return `⚠️ ${sent.text}`;
  }
  await patchEvent(ctx, event.guild_id, event.id, { message_id: sent.id, card_gone: 0 });
  return TEXT.cardBack;
}
