import { describe, expect, it } from "vitest";
import type { Activity, BotApp } from "@/api/types";
import { arrivalText, eventLine, eventSubject, eventText, fixAsk, fixRequest, MAX_RUN_MS, problemsLabel, reachesBefore, usesInLastDay } from "./activity";

const mochi = { name: "mochi", app: null };
const pebble: BotApp = { id: "1300000000000000077", name: "Pebble", avatarUrl: null, status: "ready" };
const own = { name: "pebble", app: pebble };
const event = (patch: Partial<Activity> = {}): Activity => ({
  id: "ev-1",
  kind: "command",
  name: "roll",
  ok: true,
  wallMs: 20,
  at: Date.now(),
  user: { id: "300000000000000001", name: "kit" },
  channelName: "dice-tower",
  ...patch,
});

describe("eventLine", () => {
  it("says who used which command where, as people type it on each kind of app", () => {
    expect(eventLine(mochi, event())).toEqual({ who: "kit", action: "used", code: "/mochi roll", forWhom: null, where: "#dice-tower" });
    expect(eventLine(own, event()).code).toBe("/roll");
  });
  it("puts a problem first, with what failed, for whom and where", () => {
    expect(eventLine(mochi, event({ ok: false }))).toEqual({ who: null, action: "Failed on", code: "/mochi roll", forWhom: "kit", where: "#dice-tower" });
    expect(eventLine(own, event({ ok: false })).code).toBe("/roll");
    expect(eventLine(mochi, event({ ok: false, kind: "interaction", name: "roll-again" })).code).toBe("the roll-again button");
  });
  it("reads buttons, schedules and messages too", () => {
    expect(eventLine(mochi, event({ kind: "interaction", name: "roll-again" }))).toMatchObject({ who: "kit", action: "clicked", code: "roll-again" });
    expect(eventLine(mochi, event({ kind: "schedule", name: "daily", user: null, channelName: null }))).toEqual({ who: null, action: "Ran on schedule", code: "daily", forWhom: null, where: null });
    expect(eventLine(mochi, event({ kind: "message", name: null }))).toMatchObject({ who: "kit", action: "sent a message", code: null });
    expect(eventLine(mochi, event({ kind: "message", name: null, user: null }))).toMatchObject({ who: null, action: "A message" });
  });
  it("reads reactions and members joining and leaving", () => {
    expect(eventLine(mochi, event({ kind: "reaction", name: "add ✅" }))).toEqual({ who: "kit", action: "reacted", code: "✅", forWhom: null, where: "#dice-tower" });
    expect(eventLine(mochi, event({ kind: "reaction", name: "remove ✅" }))).toMatchObject({ action: "removed a reaction", code: "✅" });
    expect(eventLine(mochi, event({ kind: "member", name: "join", channelName: null }))).toEqual({ who: "kit", action: "joined the server", code: null, forWhom: null, where: null });
    expect(eventLine(mochi, event({ kind: "member", name: "leave", ok: false }))).toMatchObject({ action: "Failed on", code: "someone leaving" });
  });
  it("reads messages edited and deleted", () => {
    expect(eventLine(mochi, event({ kind: "messageEdited", name: null }))).toEqual({ who: "kit", action: "edited a message", code: null, forWhom: null, where: "#dice-tower" });
    expect(eventLine(mochi, event({ kind: "messageDeleted", name: "1", user: null }))).toMatchObject({ who: null, action: "A message was deleted" });
    expect(eventLine(mochi, event({ kind: "messageDeleted", name: "12", user: null }))).toMatchObject({ action: "12 messages were deleted", where: "#dice-tower" });
    expect(eventLine(mochi, event({ kind: "messageEdited", name: null, ok: false }))).toMatchObject({ action: "Failed on", code: "an edited message" });
  });
});

describe("eventSubject", () => {
  it("names what an event was about", () => {
    expect(eventSubject(mochi, { kind: "schedule", name: "daily" })).toBe("its daily schedule");
    expect(eventSubject(mochi, { kind: "interaction", name: null })).toBe("a button");
    expect(eventSubject(mochi, { kind: "message", name: null })).toBe("a message");
  });
});

describe("fixRequest", () => {
  it("asks camel-builder about that bot, in plain words", () => {
    expect(fixRequest(mochi, { kind: "command", name: "Roll" })).toBe("@mochi the roll command is failing, can you fix it?");
    expect(fixRequest(own, { kind: "command", name: "roll" })).toBe("@pebble the roll command is failing, can you fix it?");
    expect(fixRequest(mochi, { kind: "interaction", name: "roll-again" })).toBe("@mochi the roll-again button is failing, can you fix it?");
    expect(fixRequest(mochi, { kind: "schedule", name: "daily" })).toBe("@mochi its daily schedule is failing, can you fix it?");
    expect(fixRequest(mochi, { kind: "message", name: null })).toBe("@mochi answering messages is failing, can you fix it?");
    // Without the mention, for the chat to put after it.
    expect(fixAsk(mochi, { kind: "command", name: "Roll" })).toBe("the roll command is failing, can you fix it?");
  });
});

describe("usesInLastDay", () => {
  it("counts every event of the last 24 hours", () => {
    const now = Date.parse("2026-10-08T12:00:00Z");
    const at = (hoursAgo: number) => ({ at: now - hoursAgo * 3_600_000 });
    expect(usesInLastDay([at(0), at(5), at(23.9), at(24), at(30)], now)).toBe(3);
    expect(usesInLastDay([], now)).toBe(0);
  });
});

describe("problemsLabel", () => {
  it("counts problems, and says when they're the only rows shown", () => {
    expect(problemsLabel(1, false)).toBe("1 problem");
    expect(problemsLabel(2, false)).toBe("2 problems");
    expect(problemsLabel(2, true)).toBe("Showing 2 problems");
  });
});

describe("eventText", () => {
  it("reads a row as one sentence", () => {
    expect(eventText(mochi, event())).toBe("kit used /mochi roll in #dice-tower");
    expect(eventText(own, event({ ok: false }))).toBe("Failed on /roll for kit in #dice-tower");
    expect(eventText(mochi, event({ kind: "schedule", name: "daily", user: null, channelName: null }))).toBe("Ran on schedule daily");
  });
});

describe("reachesBefore", () => {
  it("is true once a page of logs goes back past the longest run before the event, and a minute", () => {
    const at = Date.parse("2026-10-08T12:00:00Z");
    // Lines logged during a run that ended at `at`, or during another long one saved after it.
    expect(reachesBefore([{ at: at + 5 }, { at: at - 30_000 }], at)).toBe(false);
    expect(reachesBefore([{ at: at - MAX_RUN_MS - 59_000 }], at)).toBe(false);
    expect(reachesBefore([{ at: at + 5 }, { at: at - MAX_RUN_MS - 61_000 }], at)).toBe(true);
    expect(reachesBefore([], at)).toBe(false);
  });
});

describe("arrivalText", () => {
  it("says the new row, and how many came since it opened (so the same row twice is said twice)", () => {
    expect(arrivalText(mochi, [event()], false, 1, false)).toBe("kit used /mochi roll in #dice-tower. 1 new since you opened this.");
    expect(arrivalText(mochi, [event()], false, 2, false)).toBe("kit used /mochi roll in #dice-tower. 2 new since you opened this.");
  });
  it("counts several, and says when there may be more than fit", () => {
    expect(arrivalText(mochi, [event(), event()], false, 3, false)).toBe("2 new events, the latest: kit used /mochi roll in #dice-tower. 3 new since you opened this.");
    expect(arrivalText(mochi, [event(), event()], true, 50, false)).toBe("2 or more new events, the latest: kit used /mochi roll in #dice-tower. 50 new since you opened this.");
  });
  it("speaks of problems while only problems show", () => {
    expect(arrivalText(own, [event({ ok: false }), event({ ok: false })], false, 2, true)).toBe(
      "2 new problems, the latest: Failed on /roll for kit in #dice-tower. 2 new since you opened this.",
    );
  });
});
