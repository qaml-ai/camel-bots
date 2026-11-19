// Signing up and running an event (events.md §5.4.2, §5.4.4): Going, Maybe and Can't go on the public card (anyone),
// spots with a waiting list that moves up, Who's going, and the host's buttons there (ping everyone going, change,
// move, cancel, stop repeating, post the card again). Also `upcoming` and `manage`.
import type { Ctx, InteractionEvent, Message, Row } from "camel-bots";
import { COLORS, channelMention, idParts, privately, timestamp, userMention, zonedParts, type When } from "../core/index.ts";
import { PING_COOLDOWN, TEXT } from "./config.ts";
import { REMINDER_TIMES, type EventsCore } from "./settings.ts";
import { getDraft, getEvent, patchEvent, rsvps, saveDraft, setRsvp, updateDraft, type EventRow, type Rsvp } from "./store.ts";
import { keepOr, readEventTime, spotsOf } from "./plan.ts";
import { arm, edit, pingGoing, repostEvent, resumeEvent } from "./timeline.ts";
import { button, jump, named, panel, quietTitle, row, say, show } from "./views.ts";

/** Going, Maybe, Can't go and Who's going (`events:g:<id>:<status>`): each press edits the card and answers privately. */
export async function rsvpClick(event: InteractionEvent, ctx: Ctx, core: EventsCore): Promise<void> {
  const guild = event.guild!, user = event.user.id;
  const [, idText, status] = idParts(event.customId);
  const found = await getEvent(ctx, guild, Number(idText));
  const answer = (text: string) => ctx.reply(privately(text));
  if (!found) return void (await answer(TEXT.over));
  if (status === "who") return void (await ctx.reply(await whoCard(ctx, core, found, user, 0, false)));
  await answer((await answerEvent(ctx, core, found, user, event.user.name, status === "going" || status === "maybe" ? status : "no", event.message?.id)).said);
}

/** An answer: keep the waiting list in order, edit the card and return the private words. */
export async function answerEvent(ctx: Ctx, core: EventsCore, found: EventRow, user: string, name: string, status: "going" | "maybe" | "no", via?: string): Promise<{ said: string; now?: Rsvp["status"]; changed: boolean }> {
  const guild = found.guild_id;
  if (found.state === "ended" || found.state === "cancelled") return { said: found.state === "ended" ? TEXT.over : TEXT.wasCancelled, changed: false };
  const people = await rsvps(ctx, guild, found.id);
  const [mine] = await ctx.sql.query<Rsvp>("select user_id, name, status, at, went from events_rsvps where guild_id = ? and event_id = ? and user_id = ?", guild, found.id, user);
  let now: Rsvp["status"], said: string;
  if (status === "going") {
    if (mine?.status === "going") return { said: TEXT.already, changed: false };
    const counts = await ctx.sql.query<{ status: string; n: number }>("select status, count(*) as n from events_rsvps where guild_id = ? and event_id = ? group by status", guild, found.id);
    if (mine?.status === "waiting") {
      const [{ n } = { n: 0 }] = await ctx.sql.query<{ n: number }>("select count(*) as n from events_rsvps where guild_id = ? and event_id = ? and status = 'waiting' and (at < ? or (at = ? and user_id <= ?))", guild, found.id, mine.at, mine.at, user);
      return { said: say(TEXT.full, { n }), changed: false };
    }
    now = found.spots && (counts.find(row => row.status === "going")?.n ?? 0) >= found.spots ? "waiting" : "going";
    const last = (REMINDER_TIMES[found.remind] ?? []).at(-1);
    said = now === "waiting" ? say(TEXT.full, { n: (counts.find(row => row.status === "waiting")?.n ?? 0) + 1 })
      : found.remind === "none" || last === undefined || Date.now() >= found.starts_at - last ? TEXT.youGoingQuiet : say(TEXT.youGoing, { remind: (TEXT.remindChoices[found.remind] ?? "").replace(/ before$/, "") });
  } else [now, said] = status === "maybe" ? ["maybe", TEXT.markedMaybe] : ["no", TEXT.notGoing];
  await setRsvp(ctx, guild, found.id, user, name, now);
  const after = people.filter(person => person.user_id !== user).concat({ user_id: user, name, status: now, at: Date.now(), went: mine?.went || (now === "going" ? 1 : 0) });
  // Someone going left: the first on the waiting list is in.
  if (mine?.status === "going" && now !== "going") {
    const going = after.filter(person => person.status === "going").length;
    await moveUp(ctx, core, found, after, found.spots === null ? 1 : found.spots - going);
  }
  if (now === "going" && !mine?.went) await core.emit("events:going", { guild, event: found.id, title: found.title, user, name });
  await edit(ctx, core, found, after, via);
  return { said, now, changed: true };
}

/** Free spots go to the waiting list, first come first served; each is pinged in the event's channel. */
async function moveUp(ctx: Ctx, core: EventsCore, event: EventRow, people: Rsvp[], spots: number): Promise<void> {
  const next = await ctx.sql.query<Rsvp>("select user_id, name, status, at, went from events_rsvps where guild_id = ? and event_id = ? and status = 'waiting' order by at, user_id limit ?", event.guild_id, event.id, Math.min(20, Math.max(0, spots)));
  if (!next.length) return;
  await ctx.sql.exec("update events_rsvps set status = 'going', went = 1 where guild_id = ? and event_id = ? and user_id in (select value from json_each(?))", event.guild_id, event.id, JSON.stringify(next.map(person => person.user_id)));
  for (const person of next) { const shown = people.find(row => row.user_id === person.user_id); if (shown) { shown.status = "going"; shown.went = 1; } }
  await core.queue.add(event.guild_id, "message", next.map(person => ({ id: event.id, message: say(TEXT.spotOpened, { user: userMention(person.user_id), title: event.title, when: timestamp(event.starts_at, "R") }) })), "send");
  if (next.length === 20 && spots > 20) await core.timers.set({ guild: event.guild_id, kind: "promote", key: String(event.id), when: 1_000 });
}

/** More free spots than fit in one press: promote the next page, then update the card. */
export async function promote(ctx: Ctx, core: EventsCore, guild: string, id: number): Promise<void> {
  const event = await getEvent(ctx, guild, id);
  if (!event || !["scheduled", "live"].includes(event.state)) return;
  const people = await rsvps(ctx, guild, id);
  const [{ n } = { n: 0 }] = await ctx.sql.query<{ n: number }>("select count(*) as n from events_rsvps where guild_id = ? and event_id = ? and status = 'going'", guild, id);
  await moveUp(ctx, core, event, people, event.spots === null ? 10_000 : event.spots - n);
  await edit(ctx, core, event, people);
}

/** Who's going (private, 100 names a page). The host, the server's staff and the owner also get the host's buttons. */
async function whoCard(ctx: Ctx, core: EventsCore, event: EventRow, user: string, page: number, staffPath: boolean): Promise<Message> {
  const people = await rsvps(ctx, event.guild_id, event.id);
  const listed = people.filter(person => person.status !== "no");
  const shown = listed.slice(page * 100, page * 100 + 100);
  const section = (status: Rsvp["status"], label: string) => {
    const these = shown.filter(person => person.status === status).map((person, index) => (status === "waiting" ? `${index + 1}. ` : "") + userMention(person.user_id));
    return these.length ? `${label}\n${these.join(status === "waiting" ? "\n" : ", ")}` : "";
  };
  const going = people.filter(person => person.status === "going").length;
  const cantGo = people.length - listed.length;
  const text = [
    `## ${say(TEXT.whoTitle, { title: event.title })}`,
    section("going", `✅ **Going** (${event.spots ? `${going} of ${event.spots}` : going})`), section("maybe", "🤔 **Maybe**"), section("waiting", "⏳ **Waiting list**"),
    cantGo ? say(TEXT.cantGo, { count: cantGo }) : "", listed.length ? "" : TEXT.nobody,
  ];
  // `:s` keeps the manage view; it grants no permissions.
  const id = `events:h:${event.id}`, tail = staffPath ? ":s" : "";
  const host = user === event.host_id || (await core.isStaff(event.guild_id, user));
  const pages = Math.ceil(listed.length / 100);
  const open = event.state !== "ended" && event.state !== "cancelled";
  const rows = [
    pages > 1 && row(button(`events:w:${event.id}:${Math.max(0, page - 1)}${tail}`, "◀", "secondary", { disabled: page === 0 }), button(`events:w:${event.id}:${Math.min(pages - 1, page + 1)}${tail}:n`, "▶", "secondary", { disabled: page >= pages - 1 })),
    host && open && row(
      button(`${id}:ping${tail}`, TEXT.pingGoing, "secondary", { modal: "events-ping" }), button(`${id}:change${tail}`, TEXT.change, "secondary", { modal: "events-event" }),
      button(`${id}:cancel${tail}`, TEXT.cancelEvent, "danger"), !!event.rule && button(`${id}:stop${tail}`, TEXT.stopRepeating),
      event.card_gone === 1 && button(`${id}:repost${tail}`, TEXT.postCardAgain, "primary"), event.state === "paused" && button(`${id}:resume${tail}`, TEXT.resume, "primary"),
    ),
  ].filter((found): found is Row => !!found);
  return panel(text.filter(Boolean).join("\n"), rows, COLORS.brand);
}

/** Who's going's pages (`events:w:<id>:<page>[:s]`). */
export async function whoPage(event: InteractionEvent, ctx: Ctx, core: EventsCore): Promise<void> {
  const [, idText, page, staff] = idParts(event.customId);
  const found = await getEvent(ctx, event.guild!, Number(idText));
  if (found && staff === "s" && event.user.id !== found.host_id && !(await core.isStaff(event.guild!, event.user.id))) return void (await ctx.reply(privately(TEXT.onlyHost)));
  if (found) await show(event, ctx, await whoCard(ctx, core, found, event.user.id, Number(page), staff === "s"));
}

/** The host's buttons (`events:h:<id>:<action>[:s]`): the host or the server's staff, checked on every press. */
export async function hostClick(event: InteractionEvent, ctx: Ctx, core: EventsCore): Promise<void> {
  const guild = event.guild!;
  const [, idText, action, staff] = idParts(event.customId);
  const found = await getEvent(ctx, guild, Number(idText));
  const answer = (text: string) => ctx.reply(privately(text));
  if (!found) return void (await answer(TEXT.over));
  if (event.user.id !== found.host_id && !(await core.isStaff(guild, event.user.id))) return void (await answer(TEXT.onlyHost));
  if ((found.state === "ended" || found.state === "cancelled") && action !== "keep") return void (await answer(found.state === "ended" ? TEXT.over : TEXT.wasCancelled));
  const id = `events:h:${found.id}`, tail = staff === "s" ? ":s" : "";
  if (action === "ping") {
    const message = (event.fields?.message ?? "").trim().replace(/<@&\d+>/g, "@role");
    const result = await pingEvent(ctx, core, found, message);
    if (result.wait) return void (await ctx.reply(panel(`${result.text}\n\`\`\`\n${message}\n\`\`\``)));
    return void (await answer(result.text));
  }
  if (action === "resume") return void (await answer((await resumeEvent(ctx, core, guild, found.id)) || TEXT.changed));
  if (action === "repost") return void (await answer(await repostEvent(ctx, core, found)));
  if (action === "stop") return void (await answer(await cancelEvent(ctx, core, found, "stop")));
  if (action === "cancel") {
    const choices = found.rule ? [button(`${id}:cancel1${tail}`, TEXT.cancelThis, "danger"), button(`${id}:cancelall${tail}`, TEXT.cancelStop, "danger")] : [button(`${id}:cancel1${tail}`, TEXT.cancelIt, "danger")];
    return void (await ctx.reply(panel(say(TEXT.confirmCancel, { title: found.title, when: timestamp(found.starts_at, "F") }), [row(...choices, button(`${id}:keep${tail}`, TEXT.keepIt))])));
  }
  if (action === "keep") return void (await show(event, ctx, await whoCard(ctx, core, found, event.user.id, 0, staff === "s")));
  if (action === "cancel1" || action === "cancelall") {
    return void (await show(event, ctx, panel(await cancelEvent(ctx, core, found, action === "cancelall" ? "all" : "this"))));
  }
  if (action === "change") {
    // A new time on a weekly event: only this one, or every week from now on?
    if (event.fields?.when?.trim() && found.rule) {
      const n = await saveDraft(ctx, guild, event.user.id, "move", { id: found.id, fields: event.fields });
      return void (await ctx.reply(panel(say(JSON.parse(found.rule).days.length === 1 ? TEXT.moveWhich : TEXT.moveThis, { title: found.title }), [row(button(`events:m:${n}:one`, TEXT.onlyThis), JSON.parse(found.rule).days.length === 1 && button(`events:m:${n}:all`, TEXT.everyWeek))])));
    }
    await answer(await applyChange(ctx, core, found, event.fields, false));
  }
}

/** Ping everyone going, keeping role mentions quiet and the event's shared cooldown. */
export async function pingEvent(ctx: Ctx, core: EventsCore, found: EventRow, message: string): Promise<{ ok: boolean; text: string; wait?: number }> {
  const guild = found.guild_id;
  message = message.trim().replace(/<@&\d+>/g, "@role");
  const ms = await core.cooldown(guild, String(found.id), "ping", PING_COOLDOWN);
  if (ms) return { ok: false, text: say(TEXT.pingWait, { when: timestamp(Date.now() + ms, "R") }), wait: ms };
  const [{ n } = { n: 0 }] = await ctx.sql.query<{ n: number }>("select count(*) as n from events_rsvps where guild_id = ? and event_id = ? and status = 'going'", guild, found.id);
  if (!n) return { ok: false, text: TEXT.nobodyGoing };
  await pingGoing(ctx, core, found, `${say(TEXT.fromHost, { title: found.title })}\n${message}`, true);
  return { ok: true, text: TEXT.pinged };
}

/** Cancel this event, the series, or just the repeats after this one. */
export async function cancelEvent(ctx: Ctx, core: EventsCore, found: EventRow, what: "this" | "all" | "stop"): Promise<string> {
  const guild = found.guild_id;
  if (what === "stop") {
    await patchEvent(ctx, guild, found.id, { rule: null });
    await edit(ctx, core, { ...found, rule: null });
    return say(TEXT.wontRepeat, { title: found.title, when: timestamp(found.starts_at, "F") });
  }
  const cancelled: EventRow = { ...found, state: "cancelled", rule: what === "all" ? null : found.rule };
  await patchEvent(ctx, guild, found.id, { state: "cancelled", rule: cancelled.rule, ...(!cancelled.rule ? { next_step: null, next_at: null } : {}) });
  // Cancelling only this one still posts next week's card on time, at its end.
  if (cancelled.rule) await arm(ctx, core, cancelled);
  else await core.timers.cancel({ guild, kind: "event", key: String(found.id) });
  await pingGoing(ctx, core, cancelled, say(TEXT.isCancelled, { title: found.title }));
  await edit(ctx, core, cancelled);
  return TEXT.cancelled;
}

/** Only this one, or Every week (`events:m:<draft>:<which>`). */
export async function moveClick(event: InteractionEvent, ctx: Ctx, core: EventsCore): Promise<void> {
  const [, n, which] = idParts(event.customId);
  const draft = await getDraft<{ id: number; fields: Record<string, string> }>(ctx, event.guild!, event.user.id, "move", Number(n));
  if (typeof draft === "string") return void (await show(event, ctx, panel(draft === "expired" ? named(core, TEXT.expired) : TEXT.newer)));
  const found = await getEvent(ctx, event.guild!, draft.id);
  if (found && event.user.id !== found.host_id && !(await core.isStaff(event.guild!, event.user.id))) return void (await ctx.reply(privately(TEXT.onlyHost)));
  if (found && (found.state === "ended" || found.state === "cancelled")) return void (await show(event, ctx, panel(found.state === "ended" ? TEXT.over : TEXT.wasCancelled)));
  await updateDraft(ctx, event.guild!, event.user.id, "move", null);
  await show(event, ctx, panel(found ? await applyChange(ctx, core, found, draft.fields, which === "all" && !!found.rule && JSON.parse(found.rule).days.length === 1) : TEXT.over));
}

/** A change form's words and typed time, resolved before anything is saved. */
async function applyChange(ctx: Ctx, core: EventsCore, found: EventRow, f: Record<string, string> | undefined, everyWeek: boolean): Promise<string> {
  const values: ChangeValues = {
    title: keepOr(f?.title, found.title), place: keepOr(f?.where, found.place), details: keepOr(f?.details, found.details), spots: spotsOf(f?.spots, found.spots),
  };
  if (f?.when?.trim()) {
    // Read in the server's zone now, so a move takes its current time zone.
    const { when, error } = readEventTime(f.when.trim(), await core.timezone(found.guild_id));
    if (!when) return error!;
    values.when = when;
  }
  return changeEvent(ctx, core, found, values, everyWeek);
}

/** Undefined keeps a field; empty place/details removes it, and null spots means no limit. */
export interface ChangeValues { title?: string; place?: string; details?: string; spots?: number | null; when?: When }

/** A change: words, place and spots (raised: the waiting list moves up), and a new time (those going are pinged). */
export async function changeEvent(ctx: Ctx, core: EventsCore, found: EventRow, values: ChangeValues, everyWeek: boolean): Promise<string> {
  const updated: EventRow = {
    ...found, title: quietTitle((values.title ?? found.title).slice(0, 100)) || found.title, place: (values.place ?? found.place).slice(0, 100),
    details: (values.details ?? found.details).slice(0, 1_000), spots: values.spots === undefined ? found.spots : values.spots, updated_at: Date.now(),
  };
  const { when } = values;
  if (when) {
    Object.assign(updated, { starts_at: when.at, ends_at: when.at + (when.length ?? found.ends_at - found.starts_at), zone: when.zone });
    if (found.state === "live" && when.at > Date.now()) updated.state = "scheduled";
    if (found.rule && !everyWeek) { updated.series_at ??= found.starts_at; updated.series_zone ??= found.zone; updated.series_len ??= found.ends_at - found.starts_at; }
    if (everyWeek) {
      const p = zonedParts(when.at, when.zone);
      const old = JSON.parse(found.rule!);
      updated.rule = JSON.stringify(when.repeat ?? { ...old, days: [p.weekday], time: `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`, anchor: when.at });
      updated.series_at = null; updated.series_zone = null; updated.series_len = null;
    }
  }
  const { title, place, details, spots, starts_at, ends_at, zone, rule, series_at, series_zone, series_len, state, updated_at } = updated;
  await patchEvent(ctx, found.guild_id, found.id, { title, place, details, spots, starts_at, ends_at, zone, rule, series_at, series_zone, series_len, state, updated_at });
  const people = await rsvps(ctx, found.guild_id, found.id);
  const [{ n: going } = { n: 0 }] = await ctx.sql.query<{ n: number }>("select count(*) as n from events_rsvps where guild_id = ? and event_id = ? and status = 'going'", found.guild_id, found.id);
  await moveUp(ctx, core, updated, people, spots === null ? 10_000 : spots - going);
  if (starts_at !== found.starts_at || ends_at !== found.ends_at) await arm(ctx, core, updated);
  if (starts_at !== found.starts_at) {
    await pingGoing(ctx, core, updated, say(TEXT.moved, { title, when: timestamp(starts_at, "F") }));
  }
  await edit(ctx, core, updated, people);
  return TEXT.changed;
}

/** `upcoming` (anyone): the next events here, with links. */
export async function upcomingCard(ctx: Ctx, guild: string): Promise<Message> {
  const events = await ctx.sql.query<EventRow & { going: number }>(
    "select e.*, (select count(*) from events_rsvps r where r.guild_id = e.guild_id and r.event_id = e.id and r.status = 'going') as going from events_events e where e.guild_id = ? and e.state in ('scheduled', 'live') and e.message_id is not null order by e.starts_at limit 10",
    guild,
  );
  const lines = events.map(found => say(TEXT.upcomingLine, { title: found.title, when: timestamp(found.starts_at, "F"), count: found.going, link: jump(guild, found.channel_id, found.message_id!) }));
  return panel(`## ${TEXT.comingUp}\n${lines.join("\n") || TEXT.nothingPlanned}`, [], COLORS.brand);
}

/** `manage` (staff): upcoming events and those of the last 7 days, 🔁 on weekly ones; picking one opens its card with the host's buttons. */
export async function manageCard(ctx: Ctx, guild: string): Promise<Message> {
  const events = await ctx.sql.query<EventRow>("select * from events_events where guild_id = ? and (state in ('scheduled', 'live', 'paused') or ends_at > ?) order by state not in ('scheduled', 'live', 'paused'), case when state in ('scheduled', 'live', 'paused') then starts_at else -starts_at end limit 25", guild, Date.now() - 7 * 86_400_000);
  const lines = events.map(found => `\`#${found.id}\` ${found.rule ? "🔁 " : ""}**${found.title}** · ${channelMention(found.channel_id)} · ${timestamp(found.starts_at, "F")}`);
  const pick = row({ type: "select", customId: "events:pick", placeholder: TEXT.pickEvent, options: events.map(found => ({ label: `#${found.id} ${found.title}`.slice(0, 100), value: String(found.id) })) });
  return panel(`## ${TEXT.eventsTitle}\n${lines.join("\n") || TEXT.nothingPlanned}`, events.length ? [pick] : [], COLORS.brand);
}

/** An event picked under `manage`: its Who's going card, with the host's buttons for any staff. */
export async function pickClick(event: InteractionEvent, ctx: Ctx, core: EventsCore): Promise<void> {
  const found = await getEvent(ctx, event.guild!, Number(event.values?.[0]));
  if (found && event.user.id !== found.host_id && !(await core.isStaff(event.guild!, event.user.id))) return void (await ctx.reply(privately(TEXT.onlyHost)));
  await show(event, ctx, found ? await whoCard(ctx, core, found, event.user.id, 0, true) : await manageCard(ctx, event.guild!));
}
