import type { Activity, Bot } from "@/api/types";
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

/** What to ask camel-builder for a problem row: "The roll command is failing, can you fix it?" */
export function fixRequest(bot: ActivityBot, event: Pick<Activity, "kind" | "name">): string {
  if (event.kind === "command" && event.name) return `The ${event.name.toLowerCase()} command is failing, can you fix it?`;
  if (event.kind === "message") return "Answering messages is failing, can you fix it?";
  const subject = eventSubject(bot, event);
  return `${subject[0].toUpperCase()}${subject.slice(1)} is failing, can you fix it?`;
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
