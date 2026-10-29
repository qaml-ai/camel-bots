import { describe, expect, it } from "vitest";
import type { Activity, BotApp } from "@/api/types";
import {
  arrivalText, emptyActivity, eventLine, eventSubject, eventText, fixAsk, fixRequest, MAX_RUN_MS, problemsLabel, reachesBefore, shownEvents, usesInLastDay, usesToday, wasIgnored, wasUse, withLiveEvent, withLiveUse,
} from "./activity";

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
  it("reads a Twitch alert: which channel went live or offline", () => {
    expect(eventLine(mochi, event({ kind: "twitch", name: "online shroud", user: null, channelName: null }))).toEqual({ who: null, action: "Twitch: shroud went live", code: null, forWhom: null, where: null });
    expect(eventLine(mochi, event({ kind: "twitch", name: "offline shroud", user: null, channelName: null })).action).toBe("Twitch: shroud went offline");
    expect(eventSubject(mochi, { kind: "twitch", name: "online shroud" })).toBe("a Twitch alert");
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

describe("what it ignored", () => {
  const seen = (patch: Partial<Activity>) => event({ kind: "message", name: null, ignored: true, ...patch });
  it("says it in plain words: what it saw, and that it didn't respond", () => {
    expect(eventLine(mochi, seen({}))).toEqual({ who: null, action: "Saw a message, didn't reply", code: null, forWhom: null, where: "#dice-tower" });
    expect(eventText(mochi, seen({ channelName: null }))).toBe("Saw a message, didn't reply");
    expect(eventText(mochi, seen({ kind: "reaction", name: "add ✅" }))).toBe("Saw a reaction, didn't respond in #dice-tower");
    expect(eventText(mochi, seen({ kind: "member", name: "join", channelName: null }))).toBe("Saw someone join, didn't respond");
    expect(eventText(mochi, seen({ kind: "member", name: "leave", channelName: null }))).toBe("Saw someone leave, didn't respond");
    // A schedule by its name, which says nothing of how often it runs; or with none, just that it ran.
    expect(eventText(mochi, seen({ kind: "schedule", name: "morning-post", user: null, channelName: null }))).toBe('Ran its "morning-post" schedule, didn\'t post anything');
    expect(eventText(mochi, seen({ kind: "schedule", name: null, user: null, channelName: null }))).toBe("Ran on schedule, didn't post anything");
  });
  it("reads as before when the bot acted, when it failed, and from an API that doesn't say (unknown)", () => {
    expect(eventText(mochi, seen({ ignored: false }))).toBe("kit sent a message in #dice-tower");
    expect(eventText(mochi, seen({ ok: false }))).toBe("Failed on a message for kit in #dice-tower");
    const older = event({ kind: "message", name: null });
    expect("ignored" in older).toBe(false);
    expect(wasIgnored(older)).toBe(false);
    expect(eventText(mochi, older)).toBe("kit sent a message in #dice-tower");
  });
  it("is hidden unless asked for; a problem shows either way, and only problems while they're filtered", () => {
    // A failure the API marks ignored (it never does) shows all the same.
    const rows = [event({ id: "use" }), seen({ id: "seen" }), event({ id: "older", kind: "message", name: null }), event({ id: "failed", ok: false }), seen({ id: "odd", ok: false })];
    const ids = (filter: { problemsOnly: boolean; showIgnored: boolean }) => shownEvents(rows, filter).map((row) => row.id);
    expect(ids({ problemsOnly: false, showIgnored: false })).toEqual(["use", "older", "failed", "odd"]);
    expect(ids({ problemsOnly: false, showIgnored: true })).toEqual(["use", "seen", "older", "failed", "odd"]);
    expect(ids({ problemsOnly: true, showIgnored: false })).toEqual(["failed", "odd"]);
    expect(ids({ problemsOnly: true, showIgnored: true })).toEqual(["failed", "odd"]);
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
  it("leaves out what it saw and ignored; an event that doesn't say counts, as before", () => {
    const now = Date.parse("2026-10-08T12:00:00Z");
    expect(usesInLastDay([{ at: now, ignored: true }, { at: now, ignored: false }, { at: now }], now)).toBe(2);
  });
  it("counts what the API says is a use, as Last used does: a failed command, not a message it failed on", () => {
    const now = Date.parse("2026-10-08T12:00:00Z");
    const failedCommand = { at: now, ignored: false, used: true };
    const failedMessage = { at: now, ignored: false, used: false };
    expect(usesInLastDay([failedCommand, failedMessage, { at: now, ignored: true, used: false }], now)).toBe(1);
    expect([wasUse(failedCommand), wasUse(failedMessage)]).toEqual([true, false]);
    // From an older API: what it didn't ignore, as before.
    expect([wasUse({}), wasUse({ ignored: true }), wasUse({ ignored: false })]).toEqual([true, false, true]);
  });
  it("is the server's count when it gives one, over every event, not only the loaded ones", () => {
    const now = Date.parse("2026-10-08T12:00:00Z");
    // Its 50 newest are messages it ignored; it was used 7 times earlier in the day.
    const loaded = Array.from({ length: 50 }, () => ({ at: now, ignored: true, used: false }));
    expect(usesToday({ usesLast24h: 7 }, loaded, now)).toBe(7);
    expect(usesToday({ usesLast24h: 0 }, [{ at: now, used: true }], now)).toBe(0);
    // An older server: counted from what's loaded, as before.
    expect(usesToday({}, [{ at: now }, { at: now }], now)).toBe(2);
  });
});

describe("live events", () => {
  const page = (items: Activity[], hidden?: boolean) => ({ items, nextCursor: null, ...(hidden === undefined ? {} : { hidden }) });
  it("go into every list, newest first, at most the limit; the list without what it ignored only notes one came", () => {
    const use = event({ id: "use", used: true });
    const seen = event({ id: "seen", kind: "message", name: null, ignored: true, used: false });
    const old = [event({ id: "a" }), event({ id: "b" })];
    expect(withLiveEvent(page(old), seen, false, 2).items.map((row) => row.id)).toEqual(["seen", "a"]);
    expect(withLiveEvent(page(old, false), seen, true, 2)).toEqual(page(old, true));
    expect(withLiveEvent(page(old, false), use, true, 2).items.map((row) => row.id)).toEqual(["use", "a"]);
    // Once only.
    const twice = withLiveEvent(page(old), use, false, 5);
    expect(withLiveEvent(twice, use, false, 5)).toBe(twice);
  });
  it("move Last used and the day's uses for a use only", () => {
    const bot = { lastActivityAt: 1_000, usesLast24h: 3 };
    expect(withLiveUse(bot, { at: 2_000, used: true })).toEqual({ lastActivityAt: 2_000, usesLast24h: 4 });
    expect(withLiveUse(bot, { at: 2_000, ignored: true, used: false })).toBe(bot);
    expect(withLiveUse(bot, { at: 2_000, ignored: false, used: false })).toBe(bot);
    // An older server: no count to move; its Last used was any event's.
    expect(withLiveUse({ lastActivityAt: null }, { at: 2_000 })).toEqual({ lastActivityAt: 2_000 });
  });
});

describe("emptyActivity", () => {
  it("says Nothing yet only when nothing happened; what it ignored, or a past use, say something true", () => {
    expect(emptyActivity({ name: "mochi", lastActivityAt: null }, false)).toEqual({ title: "Nothing yet", text: "When people use mochi in Discord, it shows up here as it happens." });
    expect(emptyActivity({ name: "mochi", lastActivityAt: null }, true)).toEqual({ title: "No replies yet", text: "It has seen messages but didn't respond to them." });
    expect(emptyActivity({ name: "mochi", lastActivityAt: 1_000 }, true).title).toBe("No replies lately");
    expect(emptyActivity({ name: "mochi", lastActivityAt: 1_000 }, false).title).toBe("Nothing to show right now");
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
