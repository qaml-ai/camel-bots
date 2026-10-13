import { describe, expect, it } from "vitest";
import { z } from "zod";
import { opsBotSchema, opsHourSchema, opsUserSchema, type OpsBot, type OpsHour, type OpsUser } from "@/api/types";
import { ACTIVITY_RANGES, activity, filterBots, filterUsers, funnel, kpis, nextSort, shortAgo, signupsByDay, sortRows, spend, takeaway, untracked7d, userRows } from "./ops";

const user = (patch: Partial<OpsUser>): OpsUser => ({
  id: "u", name: "u", joined: "2026-10-01T00:00:00.000Z", ref: null, team: false, last_signin: null, last_seen: null, bots: 0, live_bots: 0,
  events_7d: 0, failed_7d: 0, people_reached_7d: 0, last_bot_event: null, own_apps: [], dm_turns: 0, builder_turns_14d: 0,
  builder_messages_total: 0, builder_messages_7d: 0, builder_messages_30d: 0, first_builder_message_day: null, last_builder_message_day: null, active_days_30d: 0, ...patch,
});
const bot = (patch: Partial<OpsBot>): OpsBot => ({
  id: "b", name: "b", owner: "u", owner_id: "u", team: false, created: null, live_version: null, published: null, runs_on: "shared camel app",
  servers: 0, events_7d: 0, failed_7d: 0, people_reached_7d: 0, last_event: null, paused: false, ...patch,
});

const USERS = [
  user({ id: "a", name: "ana", bots: 2, live_bots: 1, events_7d: 40, own_apps: [{ name: "Ana App", status: "needs_token" }, { name: "Ana Two", status: "ready" }] }),
  // Bo's bot only hears messages: not in use.
  user({ id: "b", name: "bo", bots: 1, live_bots: 1, events_7d: 0, ref: "reddit" }),
  user({ id: "c", name: "cy", bots: 1 }),
  user({ id: "d", name: "di" }),
  user({ id: "e", name: "ed" }),
  // The team's: never counted.
  user({ id: "t", name: "Rowan", team: true, bots: 3, live_bots: 3, events_7d: 900, own_apps: [{ name: "Team", status: "needs_token" }] }),
];
const BOTS = [
  bot({ id: "1", events_7d: 30 }),
  bot({ id: "2", events_7d: 10 }),
  bot({ id: "3", events_7d: 0, failed_7d: 2, untracked_7d: 12 }),
  bot({ id: "t", team: true, events_7d: 900, untracked_7d: 50 }),
];

describe("kpis", () => {
  it("counts outside bots' events from before what bots did was recorded, for the note by the figures", () => {
    expect(untracked7d(BOTS)).toBe(12);
  });
  it("counts outside accounts and their bots used, never what bots only heard", () => {
    expect(kpis(USERS, BOTS)).toEqual({ signups: 5, built: 3, published: 2, activeBots: 2, events: 40, ownApps: 2, needsToken: 1 });
  });
  it("counts a bot used only quietly (it saved data or called a service without posting) as used, in the figures and the funnel", () => {
    const quietly = [user({ id: "q", bots: 1, live_bots: 1, events_7d: 6, quiet_7d: 6 })];
    const theirs = [bot({ id: "q", events_7d: 6, quiet_7d: 6 })];
    expect([kpis(quietly, theirs).activeBots, kpis(quietly, theirs).events, funnel(quietly).at(-1)!.users]).toEqual([1, 6, 1]);
  });
  it("says it in a line, naming tokens only when some are needed", () => {
    expect(takeaway(kpis(USERS, BOTS))).toBe("5 outside people have signed up; 2 published a bot and 2 of their bots were used 40 times this week. 1 of 2 own Discord apps need a new token.");
    expect(takeaway(kpis([user({})], []))).toBe("1 outside people have signed up; 0 published a bot and 0 of their bots were used 0 times this week.");
  });
});

describe("funnel", () => {
  it("counts each step, its share of the one before, and marks the biggest drop", () => {
    expect(funnel(USERS)).toEqual([
      { step: "Signed up", users: 5, share: null, worst: false },
      { step: "Made a bot", users: 3, share: 0.6, worst: false },
      { step: "Published", users: 2, share: 2 / 3, worst: false },
      { step: "Bot in use", users: 1, share: 0.5, worst: false },
    ].map((step, index) => ({ ...step, worst: index === 1 })));
  });
  it("marks no drop when nobody is lost, and no share after a step of none", () => {
    expect(funnel([]).map((step) => [step.users, step.share, step.worst])).toEqual([[0, null, false], [0, null, false], [0, null, false], [0, null, false]]);
  });
});

describe("activity", () => {
  const row = (hour: string, kind: string, counts: Partial<OpsHour>): OpsHour => ({ hour, kind, ok: 0, failed: 0, used: 0, quiet: 0, ai: 0, heard: 0, untracked: 0, team: false, ...counts });
  const none = { commands: 0, messages: 0, quiet: 0, schedules: 0, members: 0, other: 0 };
  it("stacks outside bots' used events by what they did, quiet work a layer of its own, keeps AI work, failures and what they only heard apart, and fills empty hours", () => {
    const now = Date.parse("2026-10-11T12:30:00Z");
    const rows: OpsHour[] = [
      row("2026-10-11T12:00:00.000Z", "command", { ok: 2, used: 2, failed: 1 }),
      row("2026-10-11T12:00:00.000Z", "interaction", { ok: 1, used: 1 }),
      row("2026-10-11T12:00:00.000Z", "message", { ok: 40, used: 3, quiet: 5, heard: 31, untracked: 1, failed: 2 }),
      row("2026-10-11T12:00:00.000Z", "reaction", { ok: 1, used: 1 }),
      row("2026-10-11T12:00:00.000Z", "command", { ok: 50, used: 50, failed: 5, team: true }),
      row("2026-10-11T12:00:00.000Z", "message", { ok: 9, quiet: 9, team: true }),
      // Quiet work, whatever its kind, is one layer.
      row("2026-10-11T10:00:00.000Z", "schedule", { ok: 4, used: 1, quiet: 2, heard: 1 }),
      row("2026-10-11T10:00:00.000Z", "member", { ok: 1, quiet: 1 }),
      row("2026-10-11T10:00:00.000Z", "agent", { ok: 2, ai: 2 }),
      row("2026-10-11T10:00:00.000Z", "something-new", { ok: 1, used: 1 }),
      // Before the window.
      row("2026-10-11T08:00:00.000Z", "message", { ok: 9, used: 9, untracked: 4 }),
    ];
    const { bars, groups, untracked } = activity(rows, { by: "hour", hours: 3 }, now);
    expect(bars).toEqual([
      { at: Date.parse("2026-10-11T10:00:00Z"), used: { ...none, quiet: 3, schedules: 1, other: 1 }, ai: 2, failed: 0, heard: 1 },
      { at: Date.parse("2026-10-11T11:00:00Z"), used: none, ai: 0, failed: 0, heard: 0 },
      { at: Date.parse("2026-10-11T12:00:00Z"), used: { ...none, commands: 3, messages: 4, quiet: 5 }, ai: 0, failed: 3, heard: 31 },
    ]);
    // Quiet work counts in the used total.
    expect(bars.map((bar) => Object.values(bar.used).reduce((sum, value) => sum + value, 0))).toEqual([5, 0, 12]);
    // The legend's: only what the range has, bottom to top, quiet work by the messages bots responded to.
    expect(groups).toEqual(["commands", "messages", "quiet", "schedules", "other"]);
    expect(untracked).toBe(1);
  });
  it("reads a node's rows from before quiet work was told apart: none quiet (that node counted it as heard), the rest as they are", () => {
    const now = Date.parse("2026-10-11T12:30:00Z");
    const before = z.object({ rows: z.array(opsHourSchema) }).parse({ rows: [
      { hour: "2026-10-11T12:00:00.000Z", kind: "message", ok: 10, failed: 0, used: 2, ai: 0, heard: 8, untracked: 0, team: false },
    ] }).rows;
    const { bars, groups } = activity(before, { by: "hour", hours: 1 }, now);
    expect([bars[0].used, bars[0].heard, groups]).toEqual([{ ...none, messages: 2 }, 8, ["messages"]]);
    // Its users and bots: no quiet_7d, and events_7d as it was.
    const bots = z.array(opsBotSchema).parse([{ id: "b", name: "b", owner: "u", owner_id: "u", team: false, created: null, live_version: null, published: null, runs_on: "shared camel app",
      servers: 0, events_7d: 3, failed_7d: 0, untracked_7d: 0, people_reached_7d: 1, last_event: null, paused: false }]);
    expect([bots[0].quiet_7d, kpis([], bots).events]).toEqual([undefined, 3]);
  });
  it("by day: one bar per UTC day, today's last", () => {
    const now = Date.parse("2026-10-11T03:00:00Z");
    const rows = [row("2026-10-11T00:00:00.000Z", "command", { ok: 2, used: 2 }), row("2026-10-09T00:00:00.000Z", "message", { ok: 5, used: 1, quiet: 1, heard: 3 }), row("2026-10-08T00:00:00.000Z", "command", { ok: 7, used: 7 })];
    const { bars } = activity(rows, { by: "day", days: 3 }, now);
    expect(bars.map((bar) => [new Date(bar.at).toISOString().slice(0, 10), bar.used.commands + bar.used.messages, bar.used.quiet, bar.heard])).toEqual([["2026-10-09", 1, 1, 3], ["2026-10-10", 0, 0, 0], ["2026-10-11", 2, 0, 0]]);
  });
  it("reads an older node's rows (before used, ai, heard and untracked): they parse, their events are untracked, and by day its hourly rows are left out", () => {
    const now = Date.parse("2026-10-11T12:30:00Z");
    const old = z.object({ rows: z.array(opsHourSchema) }).parse({ rows: [
      { hour: "2026-10-11T12:00:00.000Z", kind: "message", ok: 30, failed: 2, team: false },
      { hour: "2026-10-11T11:00:00.000Z", kind: "command", ok: 4, failed: 0, team: false },
    ] }).rows;
    const hourly = activity(old, { by: "hour", hours: 2 }, now);
    expect(hourly.bars.map((bar) => [Object.values(bar.used).reduce((sum, value) => sum + value, 0), bar.ai, bar.failed, bar.heard])).toEqual([[0, 0, 0, 0], [0, 0, 2, 0]]);
    expect([hourly.groups, hourly.untracked]).toEqual([[], 34]);
    // It ignores by=day and answers hours: none at a UTC midnight, so no bar, and nothing untracked counted twice.
    const daily = activity(old, { by: "day", days: 30 }, now);
    expect(daily.bars.every((bar) => !bar.failed && !bar.heard && !bar.ai)).toBe(true);
    expect(daily.untracked).toBe(0);
    // Its users and bots too: no untracked_7d, so no note.
    const users = z.array(opsUserSchema).parse([{ ...user({}), untracked_7d: undefined }]);
    const bots = z.array(opsBotSchema).parse([{ id: "b", name: "b", owner: "u", owner_id: "u", team: false, created: null, live_version: null, published: null, runs_on: "shared camel app",
      servers: 0, events_7d: 3, failed_7d: 0, people_reached_7d: 1, last_event: null, paused: false }]);
    expect([kpis(users, bots).events, untracked7d(bots)]).toEqual([3, 0]);
  });
  it("offers hourly bars for a day and a week, daily for a month and a quarter", () => {
    expect(ACTIVITY_RANGES.map((entry) => [entry.label, entry.range])).toEqual([
      ["24 hours", { by: "hour", hours: 24 }], ["7 days", { by: "hour", hours: 168 }], ["30 days", { by: "day", days: 30 }], ["90 days", { by: "day", days: 90 }],
    ]);
  });
});

describe("signupsByDay", () => {
  const now = Date.parse("2026-10-11T08:00:00Z");
  it("fills every day of the range and ranks sources by sign-ups", () => {
    const days = signupsByDay([{ day: "2026-10-11", source: "reddit", count: 1 }, { day: "2026-10-09", source: "direct", count: 3 }, { day: "2026-09-01", source: "x", count: 5 }], 3, now);
    expect(days.days).toEqual(["2026-10-09", "2026-10-10", "2026-10-11"]);
    // x is ranked (it is in the rows) but its day is out of the range.
    expect(days.sources).toEqual(["x", "direct", "reddit"]);
    expect(days.counts).toEqual([{ x: 0, direct: 3, reddit: 0 }, { x: 0, direct: 0, reddit: 0 }, { x: 0, direct: 0, reddit: 1 }]);
    expect(days.total).toBe(4);
  });
  it("folds sources past the most into other", () => {
    const rows = ["a", "b", "c", "d"].map((source, index) => ({ day: "2026-10-11", source, count: 10 - index }));
    const days = signupsByDay(rows, 1, now, 3);
    expect(days.sources).toEqual(["a", "b", "other"]);
    expect(days.counts).toEqual([{ a: 10, b: 9, other: 15 }]);
  });
});

describe("the tables", () => {
  const rows = userRows(USERS);
  it("search names, own apps and where they came from, and hide the team's unless asked", () => {
    expect(rows[0].own_apps).toBe("Ana App (needs_token), Ana Two (ready)");
    expect(filterUsers(rows, "", false).map((row) => row.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(filterUsers(rows, "", true)).toHaveLength(6);
    expect(filterUsers(rows, " needs_TOKEN ", false).map((row) => row.id)).toEqual(["a"]);
    expect(filterUsers(rows, "reddit", false).map((row) => row.id)).toEqual(["b"]);
    expect(filterBots([bot({ id: "x", name: null, owner: "kit", runs_on: "own app: Kit" }), bot({ id: "t", team: true })], "kit", true).map((row) => row.id)).toEqual(["x"]);
  });
  it("sort text A to Z first and numbers highest first, flipping on a second click", () => {
    expect(nextSort({ key: "joined", dir: -1 }, "name")).toEqual({ key: "name", dir: 1 });
    expect(nextSort({ key: "name", dir: 1 }, "name")).toEqual({ key: "name", dir: -1 });
    expect(nextSort({ key: "name", dir: 1 }, "events_7d")).toEqual({ key: "events_7d", dir: -1 });
    expect(sortRows(rows, { key: "events_7d", dir: -1 }).map((row) => row.id).slice(0, 2)).toEqual(["t", "a"]);
    expect(sortRows([{ at: null }, { at: "2026-10-02" }, { at: "2026-10-01" }], { key: "at", dir: -1 })).toEqual([{ at: "2026-10-02" }, { at: "2026-10-01" }, { at: null }]);
  });
});

it("says how long ago, and what was spent of the cap", () => {
  const now = Date.parse("2026-10-11T12:00:00Z");
  expect([shortAgo(null, now), shortAgo("2026-10-11T11:55:00Z", now), shortAgo("2026-10-11T09:00:00Z", now), shortAgo("2026-10-08T12:00:00Z", now)]).toEqual(["", "5m ago", "3h ago", "3d ago"]);
  expect(spend(521.4, 1000)).toEqual({ spent: "$521", cap: "$1,000", share: 0.5214 });
  expect(spend(null, null)).toEqual({ spent: "—", cap: null, share: null });
});
