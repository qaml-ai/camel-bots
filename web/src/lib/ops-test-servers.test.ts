import { expect, it } from "vitest";
import { opsTestServersSchema, type OpsTestServers } from "@/api/types";
import { CAUGHT, testServerCard, testServerCaught, testServerDays, testServerPicker, testServerWeek, testServersEmpty } from "./ops-test-servers";

const count = (n: number, more: Partial<{ person: number; builder: number; owners: number; bots: number }> = {}) => ({ n, person: 0, builder: n, owners: 1, bots: 1, ...more });
const answer = (totals: OpsTestServers["totals"], people: OpsTestServers["people"] = { rows: [], totals: { on_copy: 0, on_made_up: 0, ran: 0 } }): OpsTestServers =>
  opsTestServersSchema.parse({ rows: [], totals, people });

it("the week: people testing in a copy of those testing at all, runs on a picked server of runs on a copy, and failed copies by why", () => {
  const week = testServerWeek(answer(
    { run_copy_picked: count(16), run_copy_auto: count(48), run_made_up: count(300), run_gone: count(3), run_failed: count(2), run_not_manager: count(1) },
    { rows: [], totals: { on_copy: 12, on_made_up: 33, ran: 40 } },
  ));
  expect(week.people).toEqual({ onCopy: 12, ran: 40, share: 0.3 });
  expect(week.picked).toEqual({ picked: 16, copies: 64, share: 0.25 });
  expect(week.failed).toEqual({ total: 6, gone: 3, noAnswer: 2, notManager: 1 });
});

it("no runs yet: no shares, nothing to show", () => {
  const empty = answer({});
  expect(testServerWeek(empty)).toEqual({ people: { onCopy: 0, ran: 0, share: null }, picked: { picked: 0, copies: 0, share: null }, failed: { total: 0, gone: 0, noAnswer: 0, notManager: 0 } });
  expect(testServersEmpty(empty)).toBe(true);
  expect(testServersEmpty(answer({ picker_opened: count(1) }))).toBe(false);
});

it("each UTC day of the range, today last, zeros where nobody tested", () => {
  const now = Date.parse("2026-11-03T15:00:00Z");
  const days = testServerDays(answer({}, {
    rows: [{ day: "2026-11-01", on_copy: 2, on_made_up: 5, ran: 6 }, { day: "2026-11-03", on_copy: 1, on_made_up: 0, ran: 1 }, { day: "2026-10-01", on_copy: 9, on_made_up: 9, ran: 9 }],
    totals: { on_copy: 3, on_made_up: 5, ran: 7 },
  }), 4, now);
  expect(days).toEqual({ days: ["2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03"], onCopy: [0, 2, 0, 1], onMadeUp: [0, 5, 0, 0] });
});

it("camel-builder's question: each answer, and no answer as shown minus the answers", () => {
  expect(testServerCard(answer({ card_shown: count(20), card_server: count(8), card_another: count(3), card_another_picked: count(2), card_many: count(4), card_not_now: count(1) })))
    .toEqual({ shown: 20, server: 8, another: 3, anotherPicked: 2, many: 4, notNow: 1, none: 4 });
  // Answers from before the window's first card don't make it negative.
  expect(testServerCard(answer({ card_shown: count(1), card_server: count(2) })).none).toBe(0);
});

it("the web picker and what runs on a copy caught, with how many bots", () => {
  expect(testServerPicker(answer({ picker_opened: count(10), picker_server: count(4), picker_made_up: count(1), picker_add_clicked: count(3) }))).toEqual({ opened: 10, server: 4, madeUp: 1, add: 3 });
  const caught = testServerCaught(answer({ caught_missing_channel: count(7, { bots: 3 }), caught_role_refused: count(2, { bots: 2 }) }));
  expect(caught.map((entry) => [entry.label, entry.times, entry.bots])).toEqual([
    ["A #channel the server doesn't have", 7, 3], ["A #channel written as plain text", 0, 0], ["A role above the bot's", 2, 2],
  ]);
  expect(CAUGHT.map((entry) => entry.kind)).toEqual(["caught_missing_channel", "caught_plain_channel", "caught_role_refused"]);
});
