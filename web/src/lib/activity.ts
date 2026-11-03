import { translate as translateText } from "@/i18n";
import type { Activity, Bot, EventPage, LogLine } from "@/api/types";
import { commandText } from "./commands";

type ActivityBot = Pick<Bot, "name" | "app">;

/** What an event was about, as a person would say it: "/mochi roll", "the roll-again button", "its daily schedule". */
export function eventSubject(bot: ActivityBot, event: Pick<Activity, "kind" | "name">): string {
  if (event.kind === "command") return commandText(bot, event.name ?? "");
  if (event.kind === "interaction") return event.name ? translateText("the {value1} button", { value1: String(event.name) }) : "a button";
  if (event.kind === "schedule") return event.name ? translateText("its {value1} schedule", { value1: String(event.name) }) : "its schedule";
  if (event.kind === "reaction") return translateText("a reaction");
  if (event.kind === "member") return event.name === "leave" ? "someone leaving" : "someone joining";
  if (event.kind === "messageEdited") return translateText("an edited message");
  if (event.kind === "messageDeleted") return translateText("a deleted message");
  if (event.kind === "voice") return event.name === "leave" ? "someone leaving voice" : event.name === "move" ? "someone moving voice channels" : "someone joining voice";
  if (event.kind === "boost") return translateText("a boost");
  if (event.kind === "speech") return translateText("something said in voice");
  if (event.kind === "audit") return event.name ? translateText("an audit log entry ({value1})", { value1: String(event.name) }) : "an audit log entry";
  if (event.kind === "authorized") return translateText("someone authorizing it");
  if (event.kind === "twitch") return translateText("a Twitch alert");
  if (event.kind === "presence") return event.name === "offline" ? "someone going offline" : event.name === "status" ? "a status change" : "someone coming online";
  if (event.kind === "recording") return translateText("a voice recording ending");
  if (event.kind === "erlc") return translateText("ER:LC server logs");
  return translateText("a message");
}

/**
 * One row of Activity, in parts: "kit used /mochi roll in #dice-tower", or for a problem "Failed on /mochi roll for
 * kit in #dice-tower". `code` is the part shown as code (a command, a button's id, a schedule's name).
 */
export interface EventLine {
  who: string | null;
  action: string;
  code: string | null;
  /** " for kit" on a problem row; part of `who` otherwise. */
  forWhom: string | null;
  where: string | null;
}

export function eventLine(bot: ActivityBot, event: Pick<Activity, "kind" | "name" | "ok" | "user" | "channelName" | "ignored">): EventLine {
  const who = event.user?.name ?? null;
  const where = event.channelName ? `#${event.channelName}` : null;
  if (!event.ok) return { who: null, action: "Failed on", code: eventSubject(bot, event), forWhom: who, where };
  if (wasIgnored(event)) return { who: null, action: ignoredAction(event), code: null, forWhom: null, where: event.kind === "member" ? null : where };
  if (event.kind === "command") return { who, action: "used", code: commandText(bot, event.name ?? ""), forWhom: null, where };
  if (event.kind === "interaction") return { who, action: event.name ? "clicked" : "clicked a button", code: event.name ?? null, forWhom: null, where };
  if (event.kind === "schedule") return { who: null, action: "Ran on schedule", code: event.name ?? null, forWhom: null, where };
  // A reaction's name is "add ✅" or "remove ✅"; a member event's "join" or "leave".
  if (event.kind === "reaction") return { who, action: event.name?.startsWith("remove") ? "removed a reaction" : "reacted", code: event.name?.replace(/^(add|remove) /, "") ?? null, forWhom: null, where };
  if (event.kind === "member") return { who, action: event.name === "leave" ? "left the server" : "joined the server", code: null, forWhom: null, where: null };
  if (event.kind === "messageEdited") return { who, action: who ? "edited a message" : "A message was edited", code: null, forWhom: null, where };
  // A delete's name is how many messages went.
  if (event.kind === "messageDeleted") return { who: null, action: event.name && event.name !== "1" ? translateText("{value1} messages were deleted", { value1: String(event.name) }) : "A message was deleted", code: null, forWhom: null, where };
  // A voice event's name is "join", "leave" or "move"; an audit event's what the entry did.
  if (event.kind === "voice") return { who, action: event.name === "leave" ? "left voice" : event.name === "move" ? "moved voice channels" : "joined voice", code: null, forWhom: null, where };
  if (event.kind === "boost") return { who, action: "boosted the server", code: null, forWhom: null, where };
  if (event.kind === "speech") return { who, action: who ? "spoke in voice" : "Someone spoke in voice", code: null, forWhom: null, where };
  if (event.kind === "audit") return { who: null, action: "Audit log:", code: event.name ?? null, forWhom: null, where: null };
  // A presence event's name is "online", "offline" or "status" (its custom status changed); Discord doesn't say who by name.
  // A twitch event's name is "online <login>" or "offline <login>".
  if (event.kind === "twitch") return { who: null, action: translateText("Twitch: {value1} went {value2}", { value1: String(event.name?.split(" ")[1] ?? "a channel"), value2: String((event.name?.startsWith("offline") ? translateText("offline") : translateText("live"))) }), code: null, forWhom: null, where: null };
  if (event.kind === "presence") return { who: null, action: event.name === "offline" ? "Someone went offline" : event.name === "status" ? "Someone changed their status" : "Someone came online", code: null, forWhom: null, where: null };
  if (event.kind === "authorized") return { who, action: who ? "authorized it to add them to servers" : "Someone authorized it", code: null, forWhom: null, where: null };
  if (event.kind === "recording") return { who: null, action: "A voice recording ended", code: null, forWhom: null, where };
  // An ER:LC event's name is how many log entries it brought.
  if (event.kind === "erlc") return { who: null, action: event.name && event.name !== "1" ? translateText("{value1} new ER:LC log entries", { value1: String(event.name) }) : "A new ER:LC log entry", code: null, forWhom: null, where: null };
  return { who, action: who ? "sent a message" : "A message", code: null, forWhom: null, where };
}

/**
 * Whether the bot saw this and did nothing people could see (the API's `ignored`, what the team's figures call heard).
 * Activity hides these unless asked, and they aren't uses. From an API without the field (a deploy halfway done):
 * unknown, so shown and counted as any other event, as before.
 */
export function wasIgnored(event: Pick<Activity, "ignored">): boolean {
  return event.ignored === true;
}

/**
 * What it let be, in plain words: "Saw a message, didn't reply", 'Ran its "morning-post" schedule, didn't post
 * anything'. A schedule's name, when it has one, is only its name: it may run at any interval.
 */
function ignoredAction(event: Pick<Activity, "kind" | "name">): string {
  if (event.kind === "reaction") return translateText("Saw a reaction, didn't respond");
  if (event.kind === "member") return event.name === "leave" ? "Saw someone leave, didn't respond" : "Saw someone join, didn't respond";
  if (event.kind === "schedule") return event.name ? translateText("Ran its \"{value1}\" schedule, didn't post anything", { value1: String(event.name) }) : "Ran on schedule, didn't post anything";
  return translateText("Saw a message, didn't reply");
}

/**
 * The rows Activity shows, in order: only problems while they're filtered (`problemsOnly`); otherwise everything but
 * what it ignored, unless `showIgnored` ("Show what it didn't respond to"). A problem always shows.
 */
export function shownEvents<T extends Pick<Activity, "ok" | "ignored">>(events: readonly T[], { problemsOnly, showIgnored }: { problemsOnly: boolean; showIgnored: boolean }): T[] {
  return events.filter((event) => !event.ok || (!problemsOnly && (showIgnored || !wasIgnored(event))));
}

/** A row as one sentence, for screen readers as it arrives: "kit used /mochi roll in #dice-tower". */
export function eventText(bot: ActivityBot, event: Pick<Activity, "kind" | "name" | "ok" | "user" | "channelName" | "ignored">): string {
  const line = eventLine(bot, event);
  return [line.who, line.action, line.code, line.forWhom && translateText("for {value1}", { value1: String(line.forWhom) }), line.where && translateText("in {value1}", { value1: String(line.where) })].filter(Boolean).join(" ");
}

/**
 * The longest one event can run: the backend's most wall time for an event, `EVENT_LIMITS.max.wallMs`
 * (src/runtime/run.ts). Keep the two the same.
 */
export const MAX_RUN_MS = 120_000;

/**
 * What's said when rows arrive while Activity is open (`told`, newest first; only problems while that filter is on).
 * `more`: every row shown is new, so more may have come than fit. `total`, how many came since it opened, also makes the
 * same row twice a new announcement.
 */
export function arrivalText(bot: ActivityBot, told: readonly Activity[], more: boolean, total: number, problems: boolean): string {
  const latest = eventText(bot, told[0]);
  const what = problems ? "problems" : "events";
  const head = told.length === 1 && !more ? latest : translateText("{value1}{value2} new {value3}, the latest: {value4}", { value1: String(told.length), value2: String((more ? translateText(" or more") : "")), value3: String(what), value4: String(latest) });
  return translateText("{value1}. {value2} new since you opened this.", { value1: String(head), value2: String(total) });
}

/**
 * Whether a page of logs (newest first, as they were saved) reaches back far enough that older pages can't hold an
 * event's lines. An event's `at` is when it finished; its lines were logged while it ran, so up to its run time before
 * that, and saved just after it. Lines saved later may belong to other runs that started earlier, up to the longest a
 * run can take (`MAX_RUN_MS`). So a line logged before `at - MAX_RUN_MS` (and a minute's leeway for clocks) was saved
 * before this event's.
 */
export function reachesBefore(page: readonly Pick<LogLine, "at">[], at: number): boolean {
  return page.some((line) => line.at < at - MAX_RUN_MS - 60_000);
}

/**
 * What to ask camel-builder for a problem row: "@mochi the roll command is failing, can you fix it?". It names the bot,
 * since camel-builder looks after all of a person's bots in one conversation (docs/builder.md).
 */
export function fixRequest(bot: ActivityBot, event: Pick<Activity, "kind" | "name">): string {
  return `@${bot.name} ${fixAsk(bot, event)}`;
}

/** The same, after the mention: "the roll command is failing, can you fix it?". */
export function fixAsk(bot: ActivityBot, event: Pick<Activity, "kind" | "name">): string {
  const what =
    event.kind === "command" && event.name ? translateText("the {value1} command", { value1: String(event.name.toLowerCase()) }) : event.kind === "message" ? "answering messages" : eventSubject(bot, event);
  return translateText("{value1} is failing, can you fix it?", { value1: String(what) });
}

/**
 * Uses in the 24 hours before `now` among the events loaded (`wasUse`): the bot's own count (`usesLast24h`) is the
 * server's, over all its events; this is for a server without it.
 */
export function usesInLastDay(events: readonly Pick<Activity, "at" | "ignored" | "used">[], now = Date.now()): number {
  return events.filter((event) => event.at > now - 86_400_000 && wasUse(event)).length;
}

/** The "Last 24 hours" card's count: the server's (`usesLast24h`), else what the loaded events say. */
export function usesToday(bot: Pick<Bot, "usesLast24h">, events: readonly Pick<Activity, "at" | "ignored" | "used">[], now = Date.now()): number {
  return bot.usesLast24h ?? usesInLastDay(events, now);
}

/**
 * Whether an event was a use of the bot, as its "Last used" counts them: the API's `used`, its one rule (not what it
 * ignored, nor its AI's work; of failures, only a command or a button). From an API without it, everything it didn't
 * ignore, as before.
 */
export function wasUse(event: Pick<Activity, "ignored" | "used">): boolean {
  return event.used ?? !wasIgnored(event);
}

/**
 * A list of events with one that just came live, newest first and at most `limit` long. The list of only what shows
 * (`hideIgnored`) never keeps one it ignored, so they can't push uses out; it notes one came (`hidden`), for the switch.
 * Unchanged when the list has it already.
 */
export function withLiveEvent(page: EventPage, event: Activity, hideIgnored: boolean, limit: number): EventPage {
  if (page.items.some((item) => item.id === event.id)) return page;
  if (hideIgnored && wasIgnored(event)) return page.hidden ? page : { ...page, hidden: true };
  return { ...page, items: [event, ...page.items].slice(0, limit) };
}

/** The bot with a use that just came live (`wasUse`): its "Last used" and the day's uses move at once. */
export function withLiveUse<T extends Pick<Bot, "lastActivityAt" | "usesLast24h">>(bot: T, event: Pick<Activity, "at" | "ignored" | "used">): T {
  if (!wasUse(event)) return bot;
  return { ...bot, lastActivityAt: Math.max(bot.lastActivityAt ?? 0, event.at), ...(bot.usesLast24h === undefined ? {} : { usesLast24h: bot.usesLast24h + 1 }) };
}

/**
 * What Activity says when no row shows, in plain words. "Nothing yet" only when that's true: never when it ignored
 * something (`hidden`, "Show what it didn't respond to" shows it) or has been used.
 */
export function emptyActivity(bot: Pick<Bot, "name" | "lastActivityAt">, hidden: boolean): { title: string; text: string } {
  if (hidden) return bot.lastActivityAt ? { title: translateText("No replies lately"), text: "It has seen messages lately but didn't respond to them." } : { title: translateText("No replies yet"), text: "It has seen messages but didn't respond to them." };
  if (bot.lastActivityAt) return { title: translateText("Nothing to show right now"), text: translateText("When people use {value1} in Discord, it shows up here as it happens.", { value1: String(bot.name) }) };
  return { title: translateText("Nothing yet"), text: translateText("When people use {value1} in Discord, it shows up here as it happens.", { value1: String(bot.name) }) };
}

/** "2 problems", or "Showing 2 problems" while they're the only rows shown. */
export function problemsLabel(count: number, showing: boolean): string {
  const text = `${count} ${count === 1 ? "problem" : "problems"}`;
  return showing ? translateText("Showing {value1}", { value1: String(text) }) : text;
}
