import type { Activity, Bot, LogLine } from "@/api/types";
import { commandText } from "./commands";

type ActivityBot = Pick<Bot, "name" | "app">;

/** What an event was about, as a person would say it: "/mochi roll", "the roll-again button", "its daily schedule". */
export function eventSubject(bot: ActivityBot, event: Pick<Activity, "kind" | "name">): string {
  if (event.kind === "command") return commandText(bot, event.name ?? "");
  if (event.kind === "interaction") return event.name ? `the ${event.name} button` : "a button";
  if (event.kind === "schedule") return event.name ? `its ${event.name} schedule` : "its schedule";
  return "a message";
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

export function eventLine(bot: ActivityBot, event: Pick<Activity, "kind" | "name" | "ok" | "user" | "channelName">): EventLine {
  const who = event.user?.name ?? null;
  const where = event.channelName ? `#${event.channelName}` : null;
  if (!event.ok) return { who: null, action: "Failed on", code: eventSubject(bot, event), forWhom: who, where };
  if (event.kind === "command") return { who, action: "used", code: commandText(bot, event.name ?? ""), forWhom: null, where };
  if (event.kind === "interaction") return { who, action: event.name ? "clicked" : "clicked a button", code: event.name ?? null, forWhom: null, where };
  if (event.kind === "schedule") return { who: null, action: "Ran on schedule", code: event.name ?? null, forWhom: null, where };
  return { who, action: who ? "sent a message" : "A message", code: null, forWhom: null, where };
}

/** A row as one sentence, for screen readers as it arrives: "kit used /mochi roll in #dice-tower". */
export function eventText(bot: ActivityBot, event: Pick<Activity, "kind" | "name" | "ok" | "user" | "channelName">): string {
  const line = eventLine(bot, event);
  return [line.who, line.action, line.code, line.forWhom && `for ${line.forWhom}`, line.where && `in ${line.where}`].filter(Boolean).join(" ");
}

/**
 * Whether a page of logs (newest first) reaches back before an event, so older pages can't hold its lines: a bot logs
 * while it handles an event, never before it (with a minute's leeway for clocks).
 */
export function reachesBefore(page: readonly Pick<LogLine, "at">[], at: number): boolean {
  return page.some((line) => line.at < at - 60_000);
}

/**
 * What to ask camel-builder for a problem row: "@mochi the roll command is failing, can you fix it?". It names the bot,
 * since camel-builder looks after all of a person's bots in one conversation (docs/builder.md).
 */
export function fixRequest(bot: ActivityBot, event: Pick<Activity, "kind" | "name">): string {
  const what =
    event.kind === "command" && event.name ? `the ${event.name.toLowerCase()} command` : event.kind === "message" ? "answering messages" : eventSubject(bot, event);
  return `@${bot.name} ${what} is failing, can you fix it?`;
}

/** Uses in the 24 hours before `now`, failed ones included: each is someone using the bot. */
export function usesInLastDay(events: readonly Pick<Activity, "at">[], now = Date.now()): number {
  return events.filter((event) => event.at > now - 86_400_000).length;
}

/** "2 problems", or "Showing 2 problems" while they're the only rows shown. */
export function problemsLabel(count: number, showing: boolean): string {
  const text = `${count} ${count === 1 ? "problem" : "problems"}`;
  return showing ? `Showing ${text}` : text;
}
