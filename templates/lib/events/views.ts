// What events looks like: the public card, the time zone select, and the small builders the other files use; also the
// channel check and alerts to staff, which every part needs. Every time people see is a Discord timestamp, shown in
// each reader's own zone. Change the card's colours and lines in eventCard.
import type { Button, Ctx, InteractionEvent, Message, PickerSelect, Row } from "camel-bots";
import { COLORS, channelMention, errorText, isBusy, fillTemplate, fitText, joinList, plural, timestamp, userMention, type PostResult, type PostTarget, type Repeat } from "../core/index.ts";
import { classifyRefusal } from "../core/post.ts";
import { ALERTS_PER_HOUR, TEXT } from "./config.ts";
import type { EventsCore } from "./settings.ts";
import type { EventRow, Rsvp } from "./store.ts";

/** Keep camel's transient refusals retryable, including messages core.post doesn't yet classify. */
export async function postTo(core: EventsCore, to: PostTarget, message: Message): Promise<PostResult> {
  const sent = await core.post(to, message);
  if (!sent.ok && sent.problem !== "busy" && isBusy(sent.text)) {
    await core.problem(to.guild, to.purpose, null);
    return { ...sent, problem: "busy" };
  }
  return sent;
}

export const say = (text: string, values: Record<string, string | number> = {}) => fillTemplate(text, values);
export const button = (customId: string, label: string, style: Button["style"] = "secondary", extra: Partial<Button> = {}): Button => ({ type: "button", customId, label: fitText(label, 80), style, ...extra });
/** A row of the components given, leaving out those that are false or empty (a button only some cards have). */
export const row = (...components: Array<Row["components"][number] | null | undefined | false | "">): Row => ({ type: "row", components: components.filter(Boolean) as Row["components"] });
export const channelSelect = (customId: string, placeholder: string, channel?: string): PickerSelect =>
  ({ type: "channelSelect", customId, placeholder, channelTypes: ["text", "announcement"], ...(channel ? { defaults: [channel] } : {}) });
export const jump = (guild: string, channel: string, message: string) => `https://discord.com/channels/${guild}/${channel}/${message}`;
/** A private card: one container, its text and rows. */
export const panel = (text: string, rows: Row[] = [], color: number = COLORS.muted): Message =>
  ({ layout: [{ type: "container", accentColor: color, components: [{ type: "text", content: text }, ...rows] }], ephemeral: true });
/** A click's answer: its own message edited in place (through the interaction; an edit can't say ephemeral), or a new private one. */
export function show(event: InteractionEvent, ctx: Ctx, message: Message) {
  if (!event.message || typeof message === "string") return event.message ? ctx.discord.edit(event.message.id, message) : ctx.reply(message);
  const { ephemeral: _, ...edit } = message;
  return ctx.discord.edit(event.message.id, edit as Message);
}
/** Copy that names one of events' commands ({plan}, {manage}, {upcoming}), as people type it in this bot. */
export const named = (core: { command(name: string): string }, text: string) => text.replace(/\{(plan|manage|upcoming)\}/g, (_, name: string) => `/${core.command(name)}`);
export const zoneName = (zone: string) => (/^[+-]/.test(zone) ? `UTC${zone}` : (zone.split("/").pop() ?? zone).replace(/_/g, " "));
const reasonOf = (problem: string) => TEXT.reasons[problem] ?? TEXT.reasons.other!;

/** "20:00" → "8:00 PM". */
export function clockText(time: string): string {
  const [hour, minute] = time.split(":").map(Number) as [number, number];
  return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** A weekly repeat in words: "every Friday at 8:00 PM", "every other Saturday at 2:00 PM". */
export const describeRule = (rule: Repeat) => (rule.kind === "weekly" ? `every ${rule.every === 2 ? "other " : ""}${joinList(rule.days.map(day => DAY_NAMES[day]!))} at ${clockText(rule.time)}` : "");

/** "2 hours", "1 hour 30 minutes". */
function lengthText(ms: number): string {
  const hours = Math.floor(ms / 3_600_000), minutes = Math.round((ms % 3_600_000) / 60_000);
  return [hours ? plural(hours, "hour") : "", minutes ? plural(minutes, "minute") : ""].filter(Boolean).join(" ");
}

/** The zones people pick from, labelled with the places people know (events.md §5.5); the value is its IANA name. */
const ZONES = [
  "UTC|UTC", "Pacific/Honolulu|Honolulu", "America/Anchorage|Anchorage", "America/Los_Angeles|Los Angeles", "America/Denver|Denver", "America/Chicago|Chicago",
  "America/New_York|New York", "America/Mexico_City|Mexico City", "America/Bogota|Bogotá and Lima", "America/Sao_Paulo|São Paulo and Brasília",
  "America/Argentina/Buenos_Aires|Buenos Aires", "Europe/London|London and Lisbon", "Europe/Paris|Paris, Berlin and Madrid", "Europe/Athens|Athens, Helsinki and Kyiv",
  "Europe/Istanbul|Istanbul", "Europe/Moscow|Moscow", "Asia/Riyadh|Riyadh", "Asia/Dubai|Dubai", "Asia/Karachi|Karachi", "Asia/Kolkata|India",
  "Asia/Bangkok|Bangkok and Jakarta", "Asia/Shanghai|China, Singapore and Manila", "Asia/Tokyo|Tokyo and Seoul", "Australia/Sydney|Sydney", "Pacific/Auckland|Auckland",
];

/** The time zone select: each zone with its time now ("New York · 3:15 PM"), so people pick the clock they see. */
export function zoneSelect(customId: string): Row {
  const options = ZONES.map(zone => {
    const [value, label] = zone.split("|") as [string, string];
    return { value, label: `${label} · ${new Intl.DateTimeFormat("en-US", { timeZone: value, hour: "numeric", minute: "2-digit" }).format(Date.now())}` };
  });
  return row({ type: "select", customId, placeholder: TEXT.pickZone, options });
}

/** A Discord event linked in Where (discord.com/events/<server>/<id>, or an invite with ?event=), and the rest of Where. */
export function discordEvent(place: string): { link: string; rest: string } | null {
  const found = /(https?:\/\/)?(discord\.com\/events\/\d+\/\d+|discord(?:\.gg|\.com\/invite)\/\S+\?event=\d+)/.exec(place);
  return found ? { link: `https://${found[2]}`, rest: place.replace(found[0], "").trim() } : null;
}

/** People as a card shows them: up to 30, as mentions (edits never ping) or names (a card posted again would ping). */
function names(people: readonly Rsvp[], mentions: boolean): string {
  const shown = people.slice(0, 30).map(person => (mentions ? userMention(person.user_id) : person.name)).join(", ");
  return people.length > 30 ? shown + say(TEXT.andMore, { count: people.length - 30 }) : shown;
}

export interface CardOptions {
  /** false: names, not mentions (a card posted again). */
  mentions?: boolean;
  /** Next week's card, for an ended weekly event's "Next one". */
  next?: { at: number; link: string } | null;
  /** In plan's preview: the buttons show, but do nothing. */
  preview?: boolean;
  /** A role to ping at its top (a new card only). */
  role?: string | null;
}

/** An event's public card: its time, place and details, who's going, and the sign-up buttons while it's on. */
export function eventCard(event: EventRow, people: readonly Rsvp[], options: CardOptions = {}): Message {
  const mentions = options.mentions ?? true;
  const by = (status: Rsvp["status"]) => people.filter(person => person.status === status);
  const [going, maybe, waiting] = [by("going"), by("maybe"), by("waiting")];
  const linked = discordEvent(event.place);
  const place = linked ? linked.rest : event.place;
  const over = event.state === "ended", cancelled = event.state === "cancelled";
  const status = event.state === "live" ? TEXT.happening
    : over ? say(TEXT.ended, { when: timestamp(event.ends_at, "R") }) + (options.next ? say(TEXT.nextOne, { when: timestamp(options.next.at, "F"), link: options.next.link }) : "")
    : cancelled ? TEXT.cancelled : "";
  const quiet = (text: string) => text.replace(/<@&\d+>/g, "@role");
  const about = [`## ${quiet(event.title)}`, `**${timestamp(event.starts_at, "F")}** · ${timestamp(event.starts_at, "R")} · ${lengthText(event.ends_at - event.starts_at)}`, status, place && `📍 ${quiet(place)}`, quiet(event.details)];
  const signups = [
    going.length && say(TEXT.going, { count: event.spots ? `${going.length} of ${event.spots}` : going.length, names: names(going, mentions) }),
    maybe.length && say(TEXT.maybe, { count: maybe.length, names: names(maybe, mentions) }),
    waiting.length && say(TEXT.waiting, { count: waiting.length, names: names(waiting, mentions) }),
  ].filter(Boolean);
  const id = `events:g:${event.id}`;
  const buttons = over ? [button(`${id}:who`, TEXT.whoWent)] : cancelled ? [button(`${id}:who`, TEXT.whoButton)]
    : [button(`${id}:going`, TEXT.goingButton, "success"), button(`${id}:maybe`, TEXT.maybeButton), button(`${id}:no`, TEXT.noButton), button(`${id}:who`, TEXT.whoButton)];
  const link: Button | null = linked && !over ? { type: "button", url: linked.link, label: TEXT.discordEvent, style: "link" } : null;
  const remind = event.remind === "none" ? "" : say(TEXT.remindPart, { remind: (TEXT.remindChoices[event.remind] ?? "").toLowerCase() });
  const footer = say(TEXT.footer, { host: mentions ? userMention(event.host_id) : "the host", weekly: event.rule ? TEXT.weekly : "", remind, id: event.id });
  return {
    layout: [{
      type: "container", accentColor: over || cancelled ? COLORS.muted : event.state === "live" ? COLORS.good : COLORS.brand, components: [
        ...(options.role ? [{ type: "text" as const, content: `<@&${options.role}>` }] : []),
        { type: "text", content: fitText(about.filter(Boolean).join("\n"), 1_500) },
        { type: "separator" },
        { type: "text", content: fitText(signups.join("\n") || TEXT.nobody, 2_000) },
        row(...buttons.map(found => (options.preview ? { ...found, disabled: true } : found)), link),
        { type: "text", content: footer },
      ],
    }],
  };
}

// The channel check: can the bot post there later? There's no such call, so it reads one message back
// (fetchMessages, `history: true`), which refuses as a later send would when the bot isn't added there, can't see it,
// or it's gone. Any list back passes; Send Messages shows on the first real post. Kept 10 minutes; Check again reads fresh.

export type Check = "ok" | "busy" | "not_added" | "no_access" | "gone";

export async function checkChannel(ctx: Ctx, core: EventsCore, guild: string, channel: string, fresh = false): Promise<Check> {
  const [kept] = fresh ? [] : await ctx.sql.query<{ result: Check; at: number }>("select result, at from events_checks where guild_id = ? and channel_id = ?", guild, channel);
  if (kept && kept.at > Date.now() - 600_000) return kept.result;
  let result: Check = "ok";
  try {
    await ctx.discord.fetchMessages(channel, { limit: 1 });
  } catch (error) {
    const kind = isBusy(error) ? "busy" : classifyRefusal(errorText(error));
    result = kind === "not_added" || kind === "no_access" || kind === "gone" ? kind : "busy";
  }
  // A busy answer proves nothing either way: it isn't kept, and an older answer it replaces goes.
  if (result === "busy") {
    await core.timers.set({ guild, kind: "check", key: channel, when: 60_000 });
    await ctx.sql.exec("delete from events_checks where guild_id = ? and channel_id = ?", guild, channel);
  } else await ctx.sql.exec("insert into events_checks (guild_id, channel_id, result, at) values (?, ?, ?, ?) on conflict (guild_id, channel_id) do update set result = excluded.result, at = excluded.at", guild, channel, result, Date.now());
  return result;
}

export const passes = (check: Check) => check === "ok";

/** The line a preview shows for a check: what's wrong and how to fix it, or that it's fine. */
export function checkLine(check: Check, channel: string): string {
  const lines: Record<Check, string> = { ok: TEXT.canPost, busy: TEXT.checkBusy, not_added: TEXT.notAdded, no_access: TEXT.noAccess, gone: TEXT.channelGone };
  return say(lines[check], { channel: channelMention(channel) });
}

/**
 * Tell an event's host something went wrong: in the Staff alerts channel, else the event's channel. At most
 * ALERTS_PER_HOUR a server an hour (a lost channel can't send 20).
 */
export async function alertHost(ctx: Ctx, core: EventsCore, event: EventRow, text: string, problem = "", rows: Row[] = []): Promise<void> {
  const hour = Math.floor(Date.now() / 3_600_000);
  const count = await ctx.kv.get<{ hour: number; n: number }>(`events:alerts:${event.guild_id}`);
  const n = count?.hour === hour ? count.n : 0;
  if (n >= ALERTS_PER_HOUR) return;
  await ctx.kv.set(`events:alerts:${event.guild_id}`, { hour, n: n + 1 });
  const message = panel(say(text, { host: userMention(event.host_id), title: event.title, channel: channelMention(event.channel_id), reason: reasonOf(problem) }), rows, COLORS.bad);
  const { alertChannel } = await core.settings(event.guild_id);
  for (const channel of new Set([alertChannel, event.channel_id])) {
    if (!channel) continue;
    const publicMessage = { layout: (message as { layout: never }).layout };
    const sent = await postTo(core, { guild: event.guild_id, channel, purpose: "staff-alerts" }, publicMessage);
    if (sent.ok) return;
    if (sent.problem === "busy") {
      await core.queue.add(event.guild_id, "alert", [{ id: event.id, channel, message: publicMessage }], "send");
      return;
    }
  }
}
