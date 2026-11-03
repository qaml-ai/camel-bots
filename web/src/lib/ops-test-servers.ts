import type { OpsTestServerCount, OpsTestServers } from "@/api/types";

/**
 * The Usage tab's Test channels (`test_servers`, src/app/test-server-counts.ts): whether people try their bots in a copy
 * of their real server, what camel-builder's question and the web picker lead to, and what runs on a copy caught.
 */

const DAY = 86_400_000;
const NONE: OpsTestServerCount = { n: 0, person: 0, builder: 0, owners: 0, bots: 0 };
const of = (answer: OpsTestServers, kind: string) => answer.totals[kind] ?? NONE;
const share = (part: number, whole: number) => (whole ? part / whole : null);

/** The week's three figures. */
export interface TestServerWeek {
  /** People who ran a test themselves on a copy, of everyone who ran one themselves. */
  people: { onCopy: number; ran: number; share: number | null };
  /** Runs on a copy (theirs and camel-builder's) of a server the person picked, of all runs on a copy. */
  picked: { picked: number; copies: number; share: number | null };
  /** Runs on the made-up server because a copy failed, by why. */
  failed: { total: number; gone: number; noAnswer: number; notManager: number };
}

export function testServerWeek(week: OpsTestServers): TestServerWeek {
  const picked = of(week, "run_copy_picked").n, copies = picked + of(week, "run_copy_auto").n;
  const gone = of(week, "run_gone").n, noAnswer = of(week, "run_failed").n, notManager = of(week, "run_not_manager").n;
  const { on_copy: onCopy, ran } = week.people.totals;
  return {
    people: { onCopy, ran, share: share(onCopy, ran) },
    picked: { picked, copies, share: share(picked, copies) },
    failed: { total: gone + noAnswer + notManager, gone, noAnswer, notManager },
  };
}

/** People who ran a test themselves, each UTC day of the last `days` (today last): on a copy, and on the made-up server. */
export function testServerDays(answer: OpsTestServers, days: number, now = Date.now()): { days: string[]; onCopy: number[]; onMadeUp: number[] } {
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const list = Array.from({ length: days }, (_, index) => new Date(today - (days - 1 - index) * DAY).toISOString().slice(0, 10));
  const byDay = new Map(answer.people.rows.map((row) => [row.day, row]));
  return { days: list, onCopy: list.map((day) => byDay.get(day)?.on_copy ?? 0), onMadeUp: list.map((day) => byDay.get(day)?.on_made_up ?? 0) };
}

/** camel-builder's "Which server is this bot for?": how often it showed, and what came of it. */
export interface TestServerCard {
  shown: number;
  server: number;
  another: number;
  /** Of Another server, those after which the test channel copied a server it didn't before. */
  anotherPicked: number;
  many: number;
  notNow: number;
  /** Shown, and no answer yet (or one that wasn't on the card): shown minus the answers. */
  none: number;
}

export function testServerCard(answer: OpsTestServers): TestServerCard {
  const shown = of(answer, "card_shown").n, server = of(answer, "card_server").n, another = of(answer, "card_another").n;
  const many = of(answer, "card_many").n, notNow = of(answer, "card_not_now").n;
  return { shown, server, another, anotherPicked: of(answer, "card_another_picked").n, many, notNow, none: Math.max(0, shown - server - another - many - notNow) };
}

/** The test channel's server picker on the web. */
export function testServerPicker(answer: OpsTestServers) {
  return { opened: of(answer, "picker_opened").n, server: of(answer, "picker_server").n, madeUp: of(answer, "picker_made_up").n, add: of(answer, "picker_add_clicked").n };
}

/** What runs on a copy caught, in the card's words: how many times, in how many bots. */
export const CAUGHT = [
  { kind: "caught_missing_channel", label: "A #channel the server doesn't have", definition: "A message said #name as plain text, and the copied server has no channel of that name" },
  { kind: "caught_plain_channel", label: "A #channel written as plain text", definition: "A message said #name as plain text where the server has that channel, so <#id> would have linked it" },
  { kind: "caught_role_refused", label: "A role above the bot's", definition: "Giving, taking, editing or deleting a role at or above the bot's own role was refused, as Discord refuses it live" },
] as const;

export function testServerCaught(answer: OpsTestServers) {
  return CAUGHT.map((entry) => ({ ...entry, times: of(answer, entry.kind).n, bots: of(answer, entry.kind).bots }));
}

/** Whether there is anything to show yet: none of the kinds counted in the window. */
export const testServersEmpty = (answer: OpsTestServers) => !Object.values(answer.totals).some((count) => count.n > 0);
