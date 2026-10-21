import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  opsBotSchema, opsDaySchema, opsHourSchema, opsServerSchema, opsUserSchema, type OpsActiveDay, type OpsBlocker, type OpsBot, type OpsBotCohort, type OpsBotInsight, type OpsCohort, type OpsDay,
  type OpsFailingBot, type OpsHour,
  type OpsServer, type OpsSignup, type OpsTriage, type OpsUser,
} from "@/api/types";
import {
  ACTIVITY_RANGES, FAILING, activeLines, activity, appStatus, blockerTiles, botCohortGrid, botRows, builderRows, cameFrom, chatty, cohortGrid, countryName, countSteps, dailySeries, duration, failingBots, filterBotRows, filterBots, filterBuilders,
  filterFlagged, filterStuck, filterUsers, firstLive, flaggedBots, funnel, growthTiles, hourLabel, hourTick, insightRollup, issueState, kpis, languages, lastUntrackedDay, localeName, nextSort, nextStep,
  outsideReports, percent, problemLabel, reportKind, runsOn, serverKind, serverKinds, serversPerBot, serversWithOutsideBot, shortAgo, signupCountries, signupOrigins, signupServers, signupsByDay, sizeBuckets, sourceStats, sortRows, spend, stuckPeople,
  stepLabels, stepOf, stickiness, takeaway, tokensLine, topCounts, triageLists, triageMode, turnover, uniqueServers, untracked7d, usedIn, userRows, weekChange, windowStart,
} from "./ops";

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

describe("signupServers", () => {
  it("adds up each source's sign-ups and what their servers said; rows from before it was recorded are unknown", () => {
    const rows = [
      { day: "2026-10-20", source: "direct", count: 10, manages_a_server: 2, shares_a_server: 5, unknown: 2 },
      { day: "2026-10-19", source: "direct", count: 4 },
      { day: "2026-10-20", source: "discord-page", count: 6, manages_a_server: 4, shares_a_server: 0, unknown: 1 },
    ];
    expect(signupServers(rows)).toEqual([
      { source: "direct", signups: 14, known: 8, manages: 2, shares: 5 },
      { source: "discord-page", signups: 6, known: 5, manages: 4, shares: 0 },
    ]);
  });
  it("folds sources past the most into other, which lists them", () => {
    const rows = ["a", "b", "c", "d"].map((source, index) => ({ day: "2026-10-20", source, count: 10 - index, manages_a_server: 1, shares_a_server: 1, unknown: 0 }));
    const servers = signupServers(rows, 3);
    expect(servers.map((row) => [row.source, row.signups, row.known, row.manages])).toEqual([["a", 10, 10, 1], ["b", 9, 9, 1], ["other", 15, 15, 2]]);
    expect(servers[2].parts).toEqual([
      { source: "c", signups: 8, known: 8, manages: 1, shares: 1 },
      { source: "d", signups: 7, known: 7, manages: 1, shares: 1 },
    ]);
    expect(servers[0].parts).toBeUndefined();
  });
});

describe("signupOrigins", () => {
  it("adds up each source's countries and languages, and those not recorded; rows from before them are all not recorded", () => {
    const rows: OpsSignup[] = [
      { day: "2026-10-21", source: "direct", count: 5, countries: { BR: 2, US: 1 }, country_unknown: 2, locales: { "pt-BR": 2, "en-US": 2 }, locale_unknown: 1 },
      { day: "2026-10-20", source: "direct", count: 4 },
      { day: "2026-10-21", source: "chatgpt", count: 2, countries: { IN: 1, BR: 1 }, country_unknown: 0, locales: { "en-US": 2 }, locale_unknown: 0 },
    ];
    const origins = signupOrigins(rows);
    expect(origins.rows).toEqual([
      { source: "direct", signups: 9, countries: { BR: 2, US: 1 }, noCountry: 6, locales: { "pt-BR": 2, "en-US": 2 }, noLocale: 5 },
      { source: "chatgpt", signups: 2, countries: { IN: 1, BR: 1 }, noCountry: 0, locales: { "en-US": 2 }, noLocale: 0 },
    ]);
    expect(origins.all).toEqual({ source: "all", signups: 11, countries: { BR: 3, US: 1, IN: 1 }, noCountry: 6, locales: { "pt-BR": 2, "en-US": 4 }, noLocale: 5 });
    expect(origins.recorded).toBe(true);
    // None recorded at all (a server before these, or before anyone signed in since).
    expect(signupOrigins([{ day: "2026-10-20", source: "direct", count: 4 }]).recorded).toBe(false);
  });
  it("folds sources past the most into other, which lists them, as signupServers does", () => {
    const rows = ["a", "b", "c", "d"].map((source, index) => ({ day: "2026-10-21", source, count: 10 - index, countries: { US: 1 }, country_unknown: 9 - index, locales: {}, locale_unknown: 10 - index }));
    const origins = signupOrigins(rows, 3);
    expect(origins.rows.map((row) => [row.source, row.signups, row.countries, row.noCountry])).toEqual([["a", 10, { US: 1 }, 9], ["b", 9, { US: 1 }, 8], ["other", 15, { US: 2 }, 13]]);
    expect(origins.rows[2].parts?.map((row) => row.source)).toEqual(["c", "d"]);
    expect(origins.all.signups).toBe(34);
  });
});

describe("signupCountries", () => {
  const rows: OpsSignup[] = [
    { day: "2026-10-21", source: "discord-page", count: 6, countries: { US: 3, BE: 1, SG: 1 }, country_unknown: 1, locales: {}, locale_unknown: 6 },
    { day: "2026-10-20", source: "discord-page", count: 4 },
    { day: "2026-10-21", source: "chatgpt", count: 3, countries: { IN: 2, US: 1 }, country_unknown: 0, locales: {}, locale_unknown: 3 },
    { day: "2026-10-21", source: "blog", count: 1, countries: { SE: 1 }, country_unknown: 0, locales: {}, locale_unknown: 1 },
    { day: "2026-10-21", source: "home", count: 1, countries: {}, country_unknown: 1, locales: {}, locale_unknown: 1 },
  ];
  it("adds up every source's countries, most first (then by name: Singapore before Sweden), and those not recorded; rows from before them are all not recorded", () => {
    expect(signupCountries(rows)).toEqual({
      source: "all", sources: ["discord-page", "chatgpt", "blog", "home"], countries: [{ code: "US", count: 4 }, { code: "IN", count: 2 }, { code: "BE", count: 1 }, { code: "SG", count: 1 }, { code: "SE", count: 1 }],
      recorded: 9, unknown: 6, signups: 15,
    });
  });
  it("shows one source's, or other's (the sources signupOrigins folds into it); one not in these days shows all", () => {
    expect(signupCountries(rows, "chatgpt")).toMatchObject({ source: "chatgpt", countries: [{ code: "IN", count: 2 }, { code: "US", count: 1 }], recorded: 3, unknown: 0, signups: 3 });
    const folded = signupCountries(rows, "other", 3);
    expect(folded.sources).toEqual(["discord-page", "chatgpt", "other"]);
    expect(folded).toMatchObject({ source: "other", countries: [{ code: "SE", count: 1 }], recorded: 1, unknown: 1, signups: 2 });
    expect(signupCountries(rows, "codex").source).toBe("all");
    expect(signupCountries([], "chatgpt")).toEqual({ source: "all", sources: [], countries: [], recorded: 0, unknown: 0, signups: 0 });
  });
});

describe("countSteps, stepOf and stepLabels", () => {
  it("spaces a map's shades on a log scale from 1, rounded, as many as the counts allow", () => {
    expect(countSteps(0)).toEqual([]);
    expect(countSteps(1)).toEqual([1]);
    expect(countSteps(2)).toEqual([1, 2]);
    expect(countSteps(4)).toEqual([1, 2, 3]);
    expect(countSteps(10)).toEqual([1, 2, 3, 5]);
    expect(countSteps(100)).toEqual([1, 3, 5, 20, 50]);
    expect(countSteps(1000)).toEqual([1, 5, 20, 50, 300]);
  });
  it("gives a count its shade and each shade its counts in words, the last up to the most", () => {
    const steps = countSteps(48);
    expect(steps).toEqual([1, 2, 5, 10, 20]);
    expect([0, 1, 4, 5, 19, 20, 48].map((value) => stepOf(steps, value))).toEqual([-1, 0, 1, 2, 3, 4, 4]);
    expect(stepLabels(steps, 48)).toEqual(["1", "2–4", "5–9", "10–19", "20–48"]);
    expect(stepLabels([1], 1)).toEqual(["1"]);
    expect(stepLabels([1, 2], 2)).toEqual(["1", "2"]);
  });
});

describe("topCounts, countryName and localeName", () => {
  it("keeps the biggest, ties by code, and adds up the rest", () => {
    expect(topCounts({ US: 2, BR: 5, DE: 2, FR: 1, JP: 1, XX: 0 })).toEqual({ top: [{ key: "BR", count: 5 }, { key: "DE", count: 2 }, { key: "US", count: 2 }], rest: 2 });
    expect(topCounts({})).toEqual({ top: [], rest: 0 });
  });
  it("names countries and Discord's languages in English, region kept; a code it doesn't know stays as it is", () => {
    expect(countryName("BR")).toBe("Brazil");
    expect(countryName("US")).toBe("United States");
    expect(localeName("pt-BR")).toBe("Brazilian Portuguese");
    expect(localeName("es-419")).toBe("Latin American Spanish");
    expect(localeName("fr")).toBe("French");
    expect(localeName("not a locale")).toBe("not a locale");
  });
});

describe("signupsByDay", () => {
  const now = Date.parse("2026-10-11T08:00:00Z");
  it("fills every day of the range and ranks sources by sign-ups", () => {
    const days = signupsByDay([{ day: "2026-10-11", source: "reddit", count: 1 }, { day: "2026-10-09", source: "direct", count: 3 }, { day: "2026-09-01", source: "x", count: 5 }], 3, now);
    expect(days.days).toEqual(["2026-10-09", "2026-10-10", "2026-10-11"]);
    // x is ranked (it is in the rows) but its day is out of the range.
    expect(days.sources).toEqual(["x", "direct", "reddit"]);
    expect(days.folded).toEqual([]);
    expect(days.counts).toEqual([{ x: 0, direct: 3, reddit: 0 }, { x: 0, direct: 0, reddit: 0 }, { x: 0, direct: 0, reddit: 1 }]);
    expect(days.total).toBe(4);
  });
  it("folds sources past the most into other, keeping each one's count for its breakdown", () => {
    const rows = ["a", "b", "c", "d"].map((source, index) => ({ day: "2026-10-11", source, count: 10 - index }));
    const days = signupsByDay(rows, 1, now, 3);
    expect(days.sources).toEqual(["a", "b", "other"]);
    expect(days.folded).toEqual(["c", "d"]);
    expect(days.counts).toEqual([{ a: 10, b: 9, c: 8, d: 7, other: 15 }]);
    expect(days.total).toBe(34);
  });
  it("keeps ChatGPT and Codex as their own series however few, in their rank", () => {
    const rows = [["direct", 30], ["chatgpt", 25], ["discord-page", 20], ["reddit", 6], ["x", 5], ["codex", 2], ["producthunt", 1]]
      .map(([source, count]) => ({ day: "2026-10-11", source: source as string, count: count as number }));
    const days = signupsByDay(rows, 1, now, 5);
    expect(days.sources).toEqual(["direct", "chatgpt", "discord-page", "codex", "other"]);
    expect(days.folded).toEqual(["reddit", "x", "producthunt"]);
    expect(days.counts).toEqual([{ direct: 30, chatgpt: 25, "discord-page": 20, codex: 2, reddit: 6, x: 5, producthunt: 1, other: 12 }]);
    // The servers' table folds the same way.
    expect(signupServers(rows.map((row) => ({ ...row, unknown: row.count })), 5).map((row) => [row.source, row.signups]))
      .toEqual([["direct", 30], ["chatgpt", 25], ["discord-page", 20], ["codex", 2], ["other", 12]]);
    // With room for every source, nothing folds.
    expect(signupsByDay(rows, 1, now).sources).toEqual(["direct", "chatgpt", "discord-page", "reddit", "codex", "other"]);
  });
});

describe("Sources", () => {
  const now = Date.parse("2026-10-20T12:00:00Z");
  const ago = (days: number, plusMinutes = 0) => new Date(now - days * 86_400_000 + plusMinutes * 60_000).toISOString();
  const users = [
    user({ id: "c1", source: "chatgpt", joined: ago(1), first_live_at: ago(1, 20), active_days_30d: 2 }),
    user({ id: "c2", source: "chatgpt", joined: ago(3), first_live_at: ago(3, 40), active_days_30d: 1 }),
    user({ id: "c3", source: "chatgpt", joined: ago(10), first_live_at: null, active_days_30d: 3 }),
    user({ id: "x1", source: "codex", joined: ago(2), first_live_at: null, active_days_30d: 1 }),
    user({ id: "d1", source: "direct", joined: ago(5), first_live_at: ago(5, 600), active_days_30d: 4 }),
    user({ id: "r1", ref: "reddit", joined: ago(20), first_live_at: null, active_days_30d: 1 }),
    user({ id: "old", source: "chatgpt", joined: ago(40), first_live_at: ago(40, 5), active_days_30d: 9 }),
    user({ id: "t", team: true, source: "chatgpt", joined: ago(1), first_live_at: ago(1, 1) }),
  ];
  it("per source over the window: sign-ups, share, got a bot live and how fast, active on more than one day", () => {
    const week = sourceStats(users, 7, now);
    expect(week.known).toBe(true);
    expect(week.rows).toEqual([
      { source: "chatgpt", signups: 2, share: 0.5, live: 2, medianToLive: 30 * 60_000, multiDay: 1 },
      { source: "codex", signups: 1, share: 0.25, live: 0, medianToLive: null, multiDay: 0 },
      { source: "direct", signups: 1, share: 0.25, live: 1, medianToLive: 600 * 60_000, multiDay: 1 },
    ]);
    expect(week.all).toEqual({ source: "all", signups: 4, share: 1, live: 3, medianToLive: 40 * 60_000, multiDay: 2 });
    // 30 days: ChatGPT's third, and reddit (an older API's row: its ref is its source).
    const month = sourceStats(users, 30, now);
    expect(month.rows.map((row) => [row.source, row.signups, row.multiDay])).toEqual([["chatgpt", 3, 2], ["codex", 1, 0], ["direct", 1, 1], ["reddit", 1, 0]]);
    expect(month.all.signups).toBe(6);
  });
  it("folds sources past the most into other, with each one's own figures under it", () => {
    const many = ["chatgpt", "chatgpt", "chatgpt", "direct", "direct", "nav", "nav", "blog"].map((source, index) => user({ id: `m${index}`, source, joined: ago(1), first_live_at: index === 5 ? ago(1, 30) : null }));
    const stats = sourceStats(many, 7, now, 3);
    expect(stats.rows.map((row) => [row.source, row.signups])).toEqual([["chatgpt", 3], ["direct", 2], ["other", 3]]);
    expect(stats.rows[2].parts).toEqual([
      { source: "nav", signups: 2, share: 0.25, live: 1, medianToLive: 30 * 60_000, multiDay: 0 },
      { source: "blog", signups: 1, share: 0.125, live: 0, medianToLive: null, multiDay: 0 },
    ]);
    expect(stats.rows[0].parts).toBeUndefined();
  });
  it("from an API before the source: link refs only, and says so", () => {
    const stats = sourceStats([user({ id: "a", joined: ago(1) }), user({ id: "b", ref: "x", joined: ago(1) })], 7, now);
    expect(stats.known).toBe(false);
    expect(stats.rows.map((row) => row.source)).toEqual(["direct", "x"]);
  });
  it("the first live bot's median for one source", () => {
    expect(firstLive(users, "chatgpt")).toEqual({ median: 20 * 60_000, people: 3, known: true });
    expect(firstLive(users, "codex").median).toBeNull();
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

/** `n` days of daily rows ending today, each made by `make(index)` (0: the oldest). */
const dayRows = (n: number, make: (index: number) => Partial<OpsDay>): OpsDay[] =>
  Array.from({ length: n }, (_, index) => ({
    day: new Date(Date.UTC(2026, 9, 12) - (n - 1 - index) * 86_400_000).toISOString().slice(0, 10), signups: 0, builders_active: 0, builder_messages: 0, active_users: 0,
    bots_created: 0, bots_first_live: 0, versions_published: 0, bots_active: 0, events: 0, failed_events: 0, people_reached: 0, ...make(index),
  }));

describe("week over week", () => {
  it("adds up the last 7 full days against the 7 before, or takes a day's average for people and bots a day", () => {
    // 15 days: 1 sign-up a day the first week, 2 the second, and today (still going, left out) 9; builders 3 a day, then 5.
    const days = dayRows(15, (index) => ({ signups: index === 14 ? 9 : index < 7 ? 1 : 2, builders_active: index === 14 ? 0 : index < 7 ? 3 : 5 }));
    expect(weekChange(days, (day) => day.signups)).toEqual({ now: 14, before: 7, comparable: true });
    expect(weekChange(days, (day) => day.builders_active, "average")).toEqual({ now: 5, before: 3, comparable: true });
    // Under 15 days, nothing to compare with.
    expect(weekChange(days.slice(-10), (day) => day.signups).before).toBeNull();
  });
  it("won't compare usage across days from before what bots did was recorded", () => {
    const days = dayRows(15, (index) => ({ bots_active: 4, untracked_events: index === 2 ? 30 : 0 }));
    expect(weekChange(days, (day) => day.bots_active, "average", true).comparable).toBe(false);
    expect(weekChange(days, (day) => day.bots_active, "average").comparable).toBe(true);
    expect(lastUntrackedDay(days)).toBe(days[2].day);
    // An older API's rows (no untracked_events) parse and compare.
    const old = z.array(opsDaySchema).parse(days.map(({ untracked_events: _, ...day }) => day));
    expect([weekChange(old, (day) => day.bots_active, "average", true).comparable, lastUntrackedDay(old)]).toEqual([true, null]);
  });
  it("puts each tile's figure beside its week: outside people only, and none without daily", () => {
    const users = [
      user({ id: "a", bots: 2, live_bots: 1, builder_messages_7d: 4, people_reached_7d: 10 }),
      user({ id: "b", bots: 1, builder_messages_7d: 0, people_reached_7d: 5 }),
      user({ id: "c" }),
      user({ id: "t", team: true, bots: 5, live_bots: 5, builder_messages_7d: 90, people_reached_7d: 100 }),
    ];
    const bots = [bot({ id: "1", events_7d: 3 }), bot({ id: "2" }), bot({ id: "t", team: true, events_7d: 50 })];
    const days = dayRows(15, (index) => ({ signups: index < 7 ? 0 : 1, bots_created: index === 13 ? 2 : 0, bots_active: index < 7 ? 1 : 2 }));
    const tiles = growthTiles(users, bots, days);
    expect(tiles.map((tile) => [tile.key, tile.value])).toEqual([["signups", 3], ["built", 2], ["published", 1], ["builders", 1], ["botsUsed", 1], ["reached", 15]]);
    expect(tiles.map((tile) => tile.change && [tile.change.now, tile.change.before])).toEqual([[7, 0], [2, 0], [0, 0], [0, 0], [2, 1], [0, 0]]);
    expect(growthTiles(users, bots, undefined).every((tile) => tile.change === null)).toBe(true);
    // An API from before builder_messages_7d: the active builders aren't known (not 0).
    expect(growthTiles([{ ...user({}), builder_messages_7d: undefined }], [], days)[3].value).toBeNull();
  });
  it("cuts a day's series to its range, today last", () => {
    const days = dayRows(30, (index) => ({ versions_published: index }));
    expect(dailySeries(days, 7, (day) => day.versions_published)).toEqual({ days: days.slice(-7).map((day) => day.day), values: [23, 24, 25, 26, 27, 28, 29], total: 182 });
  });
});

describe("the first live bot", () => {
  it("takes the median wait from sign-up to first live bot, outside people who published only", () => {
    const at = (minutes: number) => new Date(Date.parse("2026-10-01T00:00:00Z") + minutes * 60_000).toISOString();
    const users = [
      user({ id: "a", first_live_at: at(10) }), user({ id: "b", first_live_at: at(30) }), user({ id: "c", first_live_at: at(90) }), user({ id: "d", first_live_at: at(600) }),
      user({ id: "e", first_live_at: null }), user({ id: "t", team: true, first_live_at: at(1) }),
    ];
    expect(firstLive(users)).toEqual({ median: 60 * 60_000, people: 4, known: true });
    expect(firstLive(users.slice(0, 3)).median).toBe(30 * 60_000);
    expect(firstLive([user({ first_live_at: null })])).toEqual({ median: null, people: 0, known: true });
    // An API from before first_live_at: not known, rather than "nobody published".
    expect(firstLive([user({})]).known).toBe(false);
    // Only the team's accounts: known, and nobody outside published.
    expect(firstLive([user({ team: true, first_live_at: null })])).toEqual({ median: null, people: 0, known: true });
  });
  it("says a wait in plain units", () => {
    expect([duration(34 * 60_000), duration(60 * 60_000), duration(150 * 60_000), duration(30 * 3_600_000), duration(80 * 3_600_000), duration(20 * 86_400_000)])
      .toEqual([{ value: "34", unit: "min" }, { value: "1", unit: "hour" }, { value: "2.5", unit: "hours" }, { value: "30", unit: "hours" }, { value: "3.3", unit: "days" }, { value: "20", unit: "days" }]);
  });
});

describe("cohorts", () => {
  const cell = (cohort: string, size: number, week: number, reached: number, active: number, complete = true): OpsCohort => ({ cohort, size, week, reached, active, complete });
  it("lays sign-up weeks out oldest first, by weeks since sign-up from the first week after, a share of who had reached each", () => {
    const grid = cohortGrid([
      cell("2026-09-28", 4, 0, 4, 4), cell("2026-09-28", 4, 1, 4, 2), cell("2026-09-28", 4, 2, 3, 1, false),
      cell("2026-09-21", 10, 0, 10, 10), cell("2026-09-21", 10, 1, 10, 5), cell("2026-09-21", 10, 2, 10, 3), cell("2026-09-21", 10, 3, 10, 0, false),
      cell("2026-10-05", 2, 0, 2, 2, false),
    ]);
    expect(grid.weeks).toEqual([1, 2, 3]);
    expect(grid.cohorts.map((row) => [row.cohort, row.size, row.cells.map((entry) => entry && [entry.share, entry.complete])])).toEqual([
      ["2026-09-21", 10, [[0.5, true], [0.3, true], [0, false]]],
      ["2026-09-28", 4, [[0.5, true], [1 / 3, false], null]],
      ["2026-10-05", 2, [null, null, null]],
    ]);
  });
  it("marks a week that began before active days were recorded as a minimum", () => {
    const grid = cohortGrid([cell("2026-09-28", 4, 1, 4, 2), cell("2026-09-28", 4, 2, 4, 1), cell("2026-10-05", 3, 1, 3, 1)], 1, "2026-10-12");
    // Sep 28's week 1 began Oct 5 (before), its week 2 Oct 12 (tracked); Oct 5's week 1 began Oct 12.
    expect(grid.cohorts.map((row) => row.cells.map((entry) => entry && entry.minimum))).toEqual([[true, false], [false, null]]);
  });
  it("has no columns before anyone reaches their second week", () => {
    expect(cohortGrid([cell("2026-10-05", 2, 0, 2, 2, false)]).weeks).toEqual([]);
    expect(cohortGrid([])).toEqual({ weeks: [], cohorts: [] });
  });
});

describe("bot cohorts", () => {
  const cell = (cohort: string, size: number, week: number, reached: number, active: number, complete = true, minimum = false): OpsBotCohort => ({ cohort, size, week, reached, active, complete, minimum });
  it("lays go-live weeks out from week 0 (a bot's first 7 days, under 100% when some were never used), minimums as the server marks them", () => {
    const grid = botCohortGrid([
      cell("2026-10-05", 4, 0, 4, 3, true, true), cell("2026-10-05", 4, 1, 4, 2, false), cell("2026-09-28", 5, 2, 5, 1), cell("2026-09-28", 5, 0, 5, 5, true, true),
      cell("2026-09-28", 5, 1, 5, 2, true, true),
    ]);
    expect(grid.weeks).toEqual([0, 1, 2]);
    expect(grid.cohorts.map((row) => [row.cohort, row.size, row.cells.map((entry) => entry && [entry.share, entry.complete, entry.minimum])])).toEqual([
      ["2026-09-28", 5, [[1, true, true], [0.4, true, true], [0.2, true, false]]],
      ["2026-10-05", 4, [[0.75, true, true], [0.5, false, false], null]],
    ]);
    // A week nobody has reached yet has no cell; no rows, no grid.
    expect(botCohortGrid([cell("2026-10-19", 2, 0, 0, 0, false)]).cohorts[0].cells).toEqual([null]);
    expect(botCohortGrid([])).toEqual({ weeks: [], cohorts: [] });
  });
});

/** `n` days of actives, oldest first, ending Oct 20 (today, still going); `make` sets each day's figures. */
const activeRows = (n: number, make: (index: number) => Partial<OpsActiveDay> = () => ({})): OpsActiveDay[] =>
  Array.from({ length: n }, (_, index) => ({
    day: new Date(Date.UTC(2026, 9, 20) - (n - 1 - index) * 86_400_000).toISOString().slice(0, 10),
    builders: 0, builders_7d: 0, builders_30d: 0, builders_new: 0, builders_returning: 0, builders_back: 0, builders_lost: 0,
    bots: 0, bots_7d: 0, bots_30d: 0, bots_new: 0, bots_returning: 0, bots_back: 0, bots_lost: 0, ...make(index),
  }));

describe("who is active", () => {
  it("draws three lines from actives over the range, today last: that day, the last 7 days and the last 30, for builders or bots", () => {
    const rows = activeRows(40, (index) => ({ builders: index, builders_7d: index * 2, builders_30d: index * 3, bots: 100 + index, bots_7d: 200 + index, bots_30d: 300 + index }));
    expect(activeLines(rows, 3, "builders")).toEqual({ days: rows.slice(-3).map((row) => row.day), day: [37, 38, 39], week: [74, 76, 78], month: [111, 114, 117] });
    expect(activeLines(rows, 2, "bots")).toEqual({ days: ["2026-10-19", "2026-10-20"], day: [138, 139], week: [238, 239], month: [338, 339] });
  });
  it("takes stickiness as the average of the last 30 full days over the last full day's 30-day count, today left out", () => {
    // 31 days: 10 a day for 15 days, then 20 a day, and today (still going) 2; 50 people in the 30 days up to yesterday.
    const rows = activeRows(31, (index) => ({ builders: index === 30 ? 2 : index < 15 ? 10 : 20, builders_30d: index === 29 ? 50 : 999, bots: 6, bots_30d: index === 29 ? 24 : 0 }));
    expect(stickiness(rows, "builders")?.share).toBeCloseTo(15 / 50);
    expect(stickiness(rows, "builders")?.days).toBe(30);
    expect(stickiness(rows, "bots")?.share).toBeCloseTo(0.25);
    // More days than 30: only the last 30 full ones count.
    expect(stickiness([...activeRows(10, () => ({ builders: 500 })), ...rows], "builders")?.share).toBeCloseTo(15 / 50);
    // Fewer than 30 full days: the days there are.
    expect(stickiness(rows.slice(1), "builders")).toEqual({ share: expect.closeTo((14 * 10 + 15 * 20) / 29 / 50), days: 29 });
    // Nobody in them: no figure.
    expect(stickiness(activeRows(31), "builders")).toBeNull();
  });
  it("takes stickiness from the first active day when the 30 days begin before launch, and needs a week of them", () => {
    // 90 days, nobody until 12 full days ago, then 25 a day; 140 in the 30 days up to yesterday.
    const launched = activeRows(91, (index) => ({ builders: index >= 78 && index < 90 ? 25 : index === 90 ? 3 : 0, builders_30d: index === 89 ? 140 : 0 }));
    expect(stickiness(launched, "builders")).toEqual({ share: expect.closeTo(25 / 140), days: 12 });
    // Under a week of active days: no figure yet.
    expect(stickiness(launched.map((row, index) => (index < 84 ? { ...row, builders: 0 } : row)), "builders")).toBeNull();
  });
  it("splits each day's 7 days into new, back after a gap and returning, with lost apart, over the range", () => {
    const rows = activeRows(10, (index) => ({
      builders_7d: 10 + index, builders_new: 2, builders_back: 1, builders_returning: 7 + index, builders_lost: index, bots_7d: 5, bots_new: 5, bots_lost: 1,
    }));
    const builders = turnover(rows, 2, "builders");
    expect(builders).toEqual({ days: ["2026-10-19", "2026-10-20"], parts: { new: [2, 2], back: [1, 1], returning: [15, 16] }, lost: [8, 9], active: [18, 19] });
    // The parts add up to the 7 days' count.
    builders.active.forEach((active, index) => expect(builders.parts.new[index] + builders.parts.back[index] + builders.parts.returning[index]).toBe(active));
    expect(turnover(rows, 1, "bots")).toEqual({ days: ["2026-10-20"], parts: { new: [5], back: [0], returning: [0] }, lost: [1], active: [5] });
  });
});

const server = (patch: Partial<OpsServer>): OpsServer => ({
  guild: "1", name: "s", apps: ["shared camel app"], members: null, online: null, locale: null, community: null, verified_or_partnered: null, boost_tier: null, created: null,
  joined_at: null, counted_at: null, owner_is_builder: null, bots: ["dice"], events_7d: 0, people_reached_7d: 0, team: false, ...patch,
});

describe("servers", () => {
  const rows = [
    server({ guild: "1", name: "Big", members: 12_000, locale: "en-US", community: true, owner_is_builder: false, used_7d: 70, heard_7d: 630 }),
    // The same server again (an older API's rows per app): counted once.
    server({ guild: "1", name: "Big again", members: 12_000, locale: "en-US", community: true, used_7d: 70, heard_7d: 630 }),
    server({ guild: "2", name: "Mid", members: 300, locale: "pt-BR", community: true, owner_is_builder: false, used_7d: 7 }),
    server({ guild: "3", name: "Mine", members: 40, locale: "en-US", community: false, owner_is_builder: true }),
    server({ guild: "4", name: "Tiny", members: 3, locale: "de", community: true }),
    server({ guild: "5", name: "Fifty", members: 50, locale: "es-ES", community: true, owner_is_builder: false, heard_7d: 3 }),
    server({ guild: "6", name: "New", members: null }),
    server({ guild: "7", name: "Team's", members: 3, team: true }),
    server({ guild: "8", name: "No bot of ours", members: 900, bots: [] }),
  ];
  const withBot = serversWithOutsideBot(rows);
  it("counts each Discord server once, and only those with an outside bot", () => {
    expect(uniqueServers(rows).map((row) => row.name)).toEqual(["Big", "Mid", "Mine", "Tiny", "Fifty", "New", "Team's", "No bot of ours"]);
    expect(withBot.map((row) => row.guild)).toEqual(["1", "2", "3", "4", "5", "6"]);
  });
  it("buckets them by size, the ones not counted yet apart", () => {
    expect(sizeBuckets(withBot)).toEqual({
      buckets: [{ label: "1–10 members", value: 1 }, { label: "11–50", value: 2 }, { label: "51–250", value: 0 }, { label: "251–1,000", value: 1 }, { label: "1,000+", value: 1 }],
      unknown: 1,
    });
  });
  it("calls a server personal when it is tiny, or small, not a Community server and its owner's own; community otherwise", () => {
    expect(serverKinds(withBot)).toEqual({ personal: 2, community: 3, unknown: 1 });
    // The partnered 11,990-member server whose owner built one of its bots is a community, not their own little server.
    const partnered = server({ members: 11_990, community: true, verified_or_partnered: true, owner_is_builder: true });
    expect([serverKind(partnered), serverKind({ ...partnered, community: false, members: 51 }), serverKind({ ...partnered, community: false, members: 50 })])
      .toEqual(["Community", "Community", "Personal"]);
    expect([serverKind(server({ members: 10, community: true })), serverKind(server({ members: null, owner_is_builder: true }))]).toEqual(["Personal", ""]);
  });
  it("names main languages of Community servers only (Discord sets every other server's to English), regions together", () => {
    const spoken = languages(withBot);
    expect(spoken.items.map((item) => [item.label, item.servers, Math.round(item.value)])).toEqual([["English", 1, 25], ["German", 1, 25], ["Portuguese", 1, 25], ["Spanish", 1, 25]]);
    expect([spoken.unknown, spoken.communities]).toEqual([0, 4]);
    expect(languages(withBot, 3).items.map((item) => [item.label, item.servers])).toEqual([["English", 1], ["German", 1], ["Other", 2]]);
  });
  it("says what bots saw a day in each server, busiest first, from the server's own events", () => {
    expect(chatty(withBot).map((row) => [row.name, row.perDay, row.usedPerDay])).toEqual([["Big", 100, 10], ["Mid", 1, 1], ["Fifty", 3 / 7, 0]]);
    // An older API without them: nothing to show.
    expect(chatty(z.array(opsServerSchema).parse([{ ...server({}), used_7d: undefined }]))).toEqual([]);
  });
  it("counts live outside bots by servers, and where they run", () => {
    const bots = [
      bot({ id: "1", live_version: 2, servers: 0 }), bot({ id: "2", live_version: 1, servers: 1, runs_on: "own app: Kit" }), bot({ id: "3", live_version: 1, servers: 5 }),
      bot({ id: "4", live_version: null, servers: 0 }), bot({ id: "t", team: true, live_version: 1, servers: 2 }),
    ];
    expect(serversPerBot(bots)).toEqual([1, 1, 0, 1]);
    expect(runsOn(bots)).toEqual({ own: 1, shared: 2 });
  });
});

const insight = (patch: Partial<OpsBotInsight>): OpsBotInsight => ({
  id: "b", name: "b", owner: "u", team: false, live_version: 1, profiled_version: 1, stale: false, category: "games", tags: [], summary: "Rolls dice", features: [],
  risk: "none", risk_reasons: [], status: "done", profiled_at: "2026-10-12T00:00:00.000Z", ...patch,
});

describe("what bots do", () => {
  const rows = [
    insight({ id: "1", category: "games", tags: ["minecraft"], features: ["slash_commands", "database"] }),
    insight({ id: "2", category: "games", tags: ["minecraft", "anime"], features: ["slash_commands"] }),
    insight({ id: "3", category: "moderation", features: ["moderation", "slash_commands"] }),
    insight({ id: "4", category: "other", features: [] }),
    insight({ id: "5", category: "community", risk: "review", risk_reasons: ["spam"], features: ["schedules"] }),
    // Refused by the provider: no category, needs a look.
    insight({ id: "6", category: null, summary: null, risk: "review", risk_reasons: ["model_refused"], status: "refused" }),
    // Not looked at yet.
    insight({ id: "7", category: null, summary: null, risk: null, status: null, profiled_version: null, stale: true }),
    insight({ id: "t", team: true, category: "starter" }),
  ];
  const rollup = insightRollup(rows);
  it("counts outside published bots by category, most first, Starter and Other last", () => {
    expect([rollup.profiled, rollup.waiting]).toEqual([5, 1]);
    expect(rollup.categories.filter((entry) => entry.value).map((entry) => [entry.key, entry.value])).toEqual([["games", 2], ["moderation", 1], ["community", 1], ["other", 1]]);
    expect(rollup.categories.slice(-2).map((entry) => entry.key)).toEqual(["starter", "other"]);
    expect(rollup.categories).toHaveLength(11);
  });
  it("counts tags and features as shares of the profiled bots, and lists what needs a look", () => {
    expect(rollup.tags).toEqual([{ key: "minecraft", label: "Minecraft", value: 2 }, { key: "anime", label: "Anime", value: 1 }]);
    expect(rollup.untagged).toBe(3);
    expect(rollup.features.map((entry) => [entry.label, entry.value])).toEqual([["Slash commands", 60], ["Saves data", 20], ["Moderation", 20], ["Schedules", 20]]);
    const { flagged, refused } = flaggedBots(rows, []);
    expect([flagged.map((row) => row.id), refused.map((row) => row.id)]).toEqual([["5"], ["6"]]);
  });
  it("gives each bot in the table its kind and line, and filters by kind", () => {
    const table = botRows([bot({ id: "1", name: "dice" }), bot({ id: "7", name: "new" }), bot({ id: "x", name: "draft" })], rows);
    expect(table.map((row) => [row.id, row.kind, row.tags, row.summary])).toEqual([["1", "Games", "Minecraft", "Rolls dice"], ["7", "", "", null], ["x", "", "", null]]);
    expect(filterBotRows(table, "", false, "games").map((row) => row.id)).toEqual(["1"]);
    expect(filterBotRows(table, "minecraft", false).map((row) => row.id)).toEqual(["1"]);
  });
});

describe("Support: needs a look", () => {
  const at = (hours: number) => new Date(Date.parse("2026-10-13T12:00:00Z") - hours * 3_600_000).toISOString();
  const rows = [
    insight({ id: "spam-old", name: "blaster", risk: "review", risk_reasons: ["spam"], profiled_at: at(30) }),
    insight({ id: "refused", name: "locked", category: null, summary: null, risk: "review", risk_reasons: ["model_refused"], status: "refused", profiled_at: at(1) }),
    insight({ id: "spam-new", name: "dmall", risk: "review", risk_reasons: ["spam"], profiled_at: at(2) }),
    insight({ id: "logins", name: "freenitro", risk: "review", risk_reasons: ["spam", "steals_logins"], profiled_at: at(50), summary: "Asks members to log in for free perks" }),
    insight({ id: "raid", name: "nuke", risk: "review", risk_reasons: ["mass_damage"], profiled_at: at(10) }),
    insight({ id: "adult", name: "late", risk: "review", risk_reasons: ["adult"], profiled_at: at(3) }),
    insight({ id: "scam", name: "casino", risk: "review", risk_reasons: ["scam"], profiled_at: at(40) }),
    insight({ id: "fine", risk: "none" }),
    insight({ id: "team", team: true, risk: "review", risk_reasons: ["steals_logins"] }),
    // A reason the page doesn't know yet: after the known ones, still in the list.
    insight({ id: "new", name: "odd", risk: "review", risk_reasons: ["something_new"], profiled_at: at(0) }),
  ];
  const { flagged, refused } = flaggedBots(rows, [bot({ id: "logins", owner_id: "u_7" })]);
  it("puts stealing logins, raid tools and scams first, then the rest by how serious, each the latest looked at first; the team's never", () => {
    expect(flagged.map((row) => row.id)).toEqual(["logins", "raid", "scam", "spam-new", "spam-old", "adult", "new"]);
    expect(flagged.find((row) => row.id === "logins")).toMatchObject({ owner_id: "u_7", why: "Spam, Steals logins" });
    expect(flagged.find((row) => row.id === "raid")!.owner_id).toBeNull();
  });
  it("keeps bots flagged only because the AI wouldn't read them out of the list and its count", () => {
    expect(refused.map((row) => row.id)).toEqual(["refused"]);
    expect(flagged.some((row) => row.risk_reasons.includes("model_refused"))).toBe(false);
    // With a reason of its own as well, it is in the list.
    const both = flaggedBots([insight({ id: "x", risk: "review", risk_reasons: ["model_refused", "scam"] })], []);
    expect([both.flagged.length, both.refused.length]).toEqual([1, 0]);
  });
  it("keeps its order through a sort by Why, and searches by bot, owner, reason or what it does", () => {
    expect(sortRows(flagged, { key: "serious", dir: -1 }).map((row) => row.id)).toEqual(flagged.map((row) => row.id));
    expect(filterFlagged(flagged, "log in").map((row) => row.id)).toEqual(["logins"]);
    expect(filterFlagged(flagged, "spam").map((row) => row.id)).toEqual(["logins", "spam-new", "spam-old"]);
  });
});

describe("Support: what blocks builders", () => {
  const blocker = (patch: Partial<OpsBlocker>): OpsBlocker => ({
    id: "p", name: "p", budget: 0, budget_days: 0, tool_errors: 0, turn_errors: 0, refusals: 0, reports: 0, apps_need_token: 0, apps_turned_off: 0, last_at: null, app_refused_at: null, ...patch,
  });
  const people = [
    blocker({ id: "a", name: "ana", budget: 12, budget_days: 2, tool_errors: 1, last_at: "2026-10-13T10:00:00.000Z" }),
    blocker({ id: "b", name: "bo", turn_errors: 2, refusals: 3, reports: 1, last_at: "2026-10-12T10:00:00.000Z" }),
    blocker({ id: "c", name: "cy", apps_need_token: 2, apps_turned_off: 1, app_refused_at: "2026-10-01T00:00:00.000Z" }),
    blocker({ id: "d", name: "di", apps_need_token: 1 }),
    // Nothing at all: not stuck.
    blocker({ id: "e", name: "ed" }),
  ];
  it("adds up what got each person stuck: a chip each, times without the apps, the latest or when their app's token was refused", () => {
    const stuck = stuckPeople(people);
    expect(stuck.map((row) => [row.id, row.what.map((entry) => `${entry.key}:${entry.times}`), row.times, row.last])).toEqual([
      ["a", ["budget:12", "errors:1"], 13, "2026-10-13T10:00:00.000Z"],
      ["b", ["errors:2", "refusals:3", "reports:1"], 6, "2026-10-12T10:00:00.000Z"],
      ["c", ["token:2", "off:1"], 0, "2026-10-01T00:00:00.000Z"],
      ["d", ["token:1"], 0, null],
    ]);
    expect(stuck[1].happened).toBe("camel-builder hit an error, the AI refused, reported a problem");
    expect(filterStuck(stuck, "budget").map((row) => row.id)).toEqual(["a"]);
    expect(filterStuck(stuck, "new token").map((row) => row.id)).toEqual(["c", "d"]);
    expect(filterStuck(stuck, "bo").map((row) => row.id)).toEqual(["b"]);
    // Sorted by the latest, an app alone with no time last.
    expect(sortRows(stuck, { key: "last", dir: -1 }).map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
  });

  const failing = (patch: Partial<OpsFailingBot>): OpsFailingBot => ({
    id: "f", name: "f", owner: "ana", owner_id: "a", events: 100, failed: 0, last_failed_at: null, reason: "code", reason_failed: null, error: null, ...patch,
  });
  // What blockers answers: the bots past its line (5 failures on a tenth of their events), and how many others failed.
  const bots = [
    failing({ id: "edge", events: 50, failed: 5, reason: "wall" }),
    failing({ id: "broken", events: 40, failed: 30, reason: "code", reason_failed: 24, error: "TypeError: x is undefined" }),
    failing({ id: "tiny", events: 5, failed: 5, reason: null }),
  ];
  it("shows each bot failing a lot with the share failed and its most common reason's share, the most failed first, then the larger share", () => {
    expect(FAILING).toEqual({ failed: 5, share: 0.1 });
    const rows = failingBots(bots);
    expect(rows.map((row) => [row.id, row.share, row.reason_share])).toEqual([["broken", 0.75, 0.8], ["tiny", 1, null], ["edge", 0.1, null]]);
    expect(rows.map((row) => row.problem)).toEqual(["Its code threw an error: TypeError: x is undefined", "Failed", "Took too long"]);
    expect([percent(0.75), percent(0.004), percent(0)]).toEqual(["75%", "under 1%", "0%"]);
  });
  it("sums the six figures: people at their budget, errors, refusals, reports, apps to fix now, bots failing a lot", () => {
    const tiles = blockerTiles({ rows: people, days: [], bots, bots_below: 12 });
    expect(tiles.map((tile) => [tile.key, tile.value])).toEqual([["budget", 1], ["errors", 3], ["refusals", 3], ["reports", 1], ["apps", 4], ["failing", 3]]);
    expect(tiles.map((tile) => tile.sub)).toEqual([
      "turned away 12 times", "for 2 people · 1 in tools, 2 failed replies", "for 1 person", "from 1 person", "right now · 3 need a new token, 1 turned off",
      "at least 5 failures, 10% of their events",
    ]);
    // Stuck people's chips say it as the figures do.
    expect(stuckPeople(people)[1].happened).toContain("the AI refused");
  });
  it("lists the reports the figure counts: its UTC days, outside people still here, newest first", () => {
    const report = (id: string, user: string | null, at: string) => ({ id, at, kind: "bug", user_id: user, user_name: user, summary: "It broke", emailed: true, replies: 0 });
    const users = [user({ id: "a" }), user({ id: "t", team: true })];
    const since = windowStart(7, Date.parse("2026-10-13T09:00:00Z"));
    expect(since).toBe("2026-10-07T00:00:00.000Z");
    const reports = [
      report("1", "a", "2026-10-10T00:00:00Z"), report("2", "t", "2026-10-12T00:00:00Z"), report("3", null, "2026-10-11T00:00:00Z"),
      // Within 7 × 24 hours, but before the first UTC day the figures count.
      report("4", "a", "2026-10-06T20:00:00Z"), report("5", "a", "2026-10-07T00:00:00Z"),
    ];
    expect(outsideReports(reports, users, since).map((row) => row.id)).toEqual(["1", "5"]);
  });
  it("names each report's kind, Get help's requests too", () => {
    expect(["bug", "feedback", "help", "other"].map(reportKind)).toEqual(["Bug", "Feedback", "Help request", "other"]);
  });
});

describe("Top builders", () => {
  it("says where people came from in words, and finds them by their bots' names", () => {
    expect([cameFrom("discord-page"), cameFrom(null), cameFrom("direct"), cameFrom("reddit"), cameFrom("chatgpt"), cameFrom("codex"), cameFrom("mcp")])
      .toEqual(["Discord page", "Direct", "Direct", "reddit", "ChatGPT", "Codex", "Other MCP app"]);
    // The derived source wins over the ref; an older API's row has only its ref.
    expect(builderRows([user({ id: "g", ref: null, source: "chatgpt" }), user({ id: "h", ref: "reddit" })], []).map((row) => row.came_from)).toEqual(["ChatGPT", "reddit"]);
    // An account /camel create made in Discord (src/app/builder-dm.ts), and one a DM to camelBot made.
    expect(cameFrom("camel-create")).toBe("/camel create");
    expect(cameFrom("discord-dm")).toBe("DM to camelBot");
    // The sales site's tags, by where on camelai.com the link sits.
    expect(["bot-page", "home", "nav", "nav-login", "blog", "pricing"].map(cameFrom)).toEqual(["camelBot page", "Home page", "Top menu", "Top menu's Log in", "Blog", "Pricing page"]);
    expect(cameFrom("app-directory")).toBe("Discord App Directory");
    const rows = builderRows([user({ id: "a", name: "ana", ref: "discord-page" }), user({ id: "t", name: "Rowan", team: true })], [bot({ id: "1", name: "trivia", owner_id: "a" })]);
    expect(rows[0]).toMatchObject({ came_from: "Discord page", bot_names: "trivia" });
    expect(filterBuilders(rows, "TRIVIA", false).map((row) => row.id)).toEqual(["a"]);
    // By the tag too, not only its words.
    expect(filterBuilders(rows, "discord-page", false).map((row) => row.id)).toEqual(["a"]);
    expect(filterBuilders(rows, "", true)).toHaveLength(2);
    // Words sort A to Z on the first click, as names do.
    expect(["came_from", "kind", "tags", "language", "apps"].map((key) => nextSort({ key: "bots", dir: -1 }, key).dir)).toEqual([1, 1, 1, 1, 1]);
  });
  it("shows each person's own apps with their status in words, and finds whose app needs a new token", () => {
    expect(["ready", "needs_token", "disabled", "deleted"].map((status) => [appStatus(status).label, appStatus(status).tone])).toEqual([
      ["Working", "ok"], ["Needs a new token", "bad"], ["Turned off", "bad"], ["Deleted in Discord", undefined],
    ]);
    const rows = builderRows(USERS, []);
    const ana = rows.find((row) => row.id === "a")!;
    expect([ana.apps, ana.needs_token]).toEqual(["Ana App (Needs a new token), Ana Two (Working)", true]);
    // Any order of the words: "needs token" finds "Needs a new token"; the team's only when asked.
    expect(filterBuilders(rows, "needs token", false).map((row) => row.id)).toEqual(["a"]);
    expect(filterBuilders(rows, "needs token", true).map((row) => row.id)).toEqual(["a", "t"]);
    expect(filterBuilders(rows, "turned off", false)).toEqual([]);
    // The header's line, apart from the rest, to link to whose.
    expect([takeaway(kpis(USERS, BOTS), false).endsWith("this week."), tokensLine(kpis(USERS, BOTS)), tokensLine(kpis([user({})], []))])
      .toEqual([true, "1 of 2 own Discord apps need a new token.", null]);
  });
});

it("counts quiet work once: in its own group, and in the bar's used total", () => {
  const { bars } = activity([{ hour: "2026-10-11T12:00:00.000Z", kind: "message", ok: 9, failed: 0, used: 2, quiet: 3, ai: 0, heard: 4, untracked: 0, team: false }], { by: "hour", hours: 1 }, Date.parse("2026-10-11T12:10:00Z"));
  expect([bars[0].used.quiet, bars[0].used.messages, usedIn(bars[0])]).toEqual([3, 2, 5]);
  // Rows from before quiet: none.
  const old = z.array(opsHourSchema).parse([{ hour: "2026-10-11T12:00:00.000Z", kind: "message", ok: 9, failed: 0, used: 2, ai: 0, heard: 7, untracked: 0, team: false }]);
  expect(usedIn(activity(old, { by: "hour", hours: 1 }, Date.parse("2026-10-11T12:10:00Z")).bars[0])).toBe(2);
});

describe("hour labels", () => {
  it("say the half hour where hours start on it, in the viewer's zone", () => {
    const at = Date.parse("2026-10-11T01:00:00Z");
    expect([hourLabel(at, "UTC"), hourLabel(at, "Asia/Kolkata"), hourLabel(at, "Asia/Kathmandu")]).toEqual(["Oct 11, 1 AM", "Oct 11, 6:30 AM", "Oct 11, 6:45 AM"]);
    expect([hourTick(at, "UTC"), hourTick(at, "Asia/Kolkata")]).toEqual(["1 AM", "6:30 AM"]);
  });
  it("can read the same twice where clocks go back, so a bar is known by its time, not its label", () => {
    const now = Date.parse("2026-11-01T07:30:00Z");
    const rows = ["2026-11-01T05:00:00.000Z", "2026-11-01T06:00:00.000Z"].map((hour) => ({ hour, kind: "command", ok: 1, failed: 0, used: 1, quiet: 0, ai: 0, heard: 0, untracked: 0, team: false }));
    const { bars } = activity(rows, { by: "hour", hours: 3 }, now);
    const labels = bars.slice(0, 2).map((bar) => hourLabel(bar.at, "America/New_York"));
    expect(labels).toEqual(["Nov 1, 1 AM", "Nov 1, 1 AM"]);
    expect(new Set(bars.map((bar) => bar.at)).size).toBe(bars.length);
  });
});

describe("quiet use, once", () => {
  it("is one layer and counted once in a bar's total, and in the figures that read events_7d", () => {
    const { bars, groups } = activity([{ hour: "2026-10-11T12:00:00.000Z", kind: "message", ok: 1, failed: 0, used: 0, quiet: 1, ai: 0, heard: 0, untracked: 0, team: false }], { by: "hour", hours: 1 }, Date.parse("2026-10-11T12:10:00Z"));
    expect(groups).toEqual(["quiet"]);
    expect([usedIn(bars[0]), bars[0].used.quiet]).toEqual([1, 1]);
    // A person whose bot only worked quietly: their bot is in use, used once, and reached nobody.
    const quietly = user({ id: "q", bots: 1, live_bots: 1, events_7d: 1, quiet_7d: 1, people_reached_7d: 0 });
    expect(kpis([quietly], [bot({ id: "b", events_7d: 1, quiet_7d: 1 })])).toMatchObject({ activeBots: 1, events: 1 });
    expect(funnel([quietly]).at(-1)!.users).toBe(1);
    expect(growthTiles([quietly], [bot({ id: "b", events_7d: 1, quiet_7d: 1 })], undefined).find((tile) => tile.key === "reached")!.value).toBe(0);
  });
});

describe("the triage agent's view", () => {
  const issue = (fields: Partial<NonNullable<OpsTriage["rows"][number]["issue"]>> = {}) => ({ state: "open", number: 41, url: "https://github.com/o/r/issues/41", title: "A title", labels: ["triage"], opened_at: null, ...fields });
  const row = (key: string, fields: Partial<OpsTriage["rows"][number]> = {}): OpsTriage["rows"][number] =>
    ({ key, class: "user_fault", check: key.split(":")[0], severity: "warn", open: 1, affected: 1, occurrences: 1, oldest_open: null, undrafted: 0, issue: null, next: "nothing: resolved", ...fields });

  it("says what the agent will do next in a word or two, then why in its words", () => {
    expect(nextStep("nothing: its list keeps itself up to date")).toEqual({ action: "Nothing", why: "its list keeps itself up to date" });
    expect(nextStep("upsert_issue: it has no issue yet")).toEqual({ action: "File an issue", why: "it has no issue yet" });
    expect(nextStep("upsert_issue: it is back, and reopens its issue").action).toBe("Reopen its issue");
    expect(nextStep("upsert_issue with new requesters when another report is the same theme")).toEqual({ action: "Add requesters", why: "with new requesters when another report is the same theme" });
    expect(nextStep("draft_reply for each occurrence without one: below the line for an issue")).toEqual({ action: "Draft replies", why: "below the line for an issue" });
    expect(nextStep("set_status in a later run: 3 looks at the code a run")).toEqual({ action: "Check the code, later", why: "3 looks at the code a run" });
    expect(nextStep("draft_requester_note, then close_issue: it shipped")).toEqual({ action: "Note for requesters", why: "it shipped" });
    expect(nextStep("comment_issue: it materially changed").action).toBe("Comment");
    expect(nextStep("nothing")).toEqual({ action: "Nothing", why: "" });
    expect(nextStep("Something new")).toEqual({ action: "Something new", why: "" });
    expect(nextStep(null).action).toBe("—");
  });

  it("names a problem by its check, an alarm by its name and a theme by its slug", () => {
    expect(problemLabel("bot_failures:handler", "bot_failures")).toBe("Bot events failing");
    expect(problemLabel("alarm:bots-5xx", "aws_alarm")).toBe("Alarm: bots-5xx");
    expect(problemLabel("feature:dark-mode")).toBe("Feature: dark mode");
    expect(problemLabel("report:token-refused")).toBe("Report: token refused");
    expect(problemLabel("new_check:x", "new_check")).toBe("new_check");
  });

  it("says where an issue stands: open, closed by a person, held by a person's label, or none", () => {
    expect(issueState(issue())).toEqual({ label: "Open", tone: "bad" });
    expect(issueState(issue({ state: "closed", closed_by: "a person" }))).toEqual({ label: "Closed by a person", tone: "ok" });
    expect(issueState(issue({ state: "closed" })).label).toBe("Closed");
    expect(issueState(issue({ held_label: "by-design" })).label).toBe("Held: by-design");
    expect(issueState(null).label).toBe("No issue");
    expect(issueState(null, "Would-be title").label).toBe("Dry run only");
  });

  it("splits problems with an issue from those without, themes apart; issues whose findings are gone go with the filed", () => {
    const triage: OpsTriage = {
      summary: { mode: "on" },
      rows: [row("bot_failures:handler", { issue: issue(), last_seen: "2026-10-14T10:00:00.000Z" }), row("silent_bot:stopped")],
      others: [
        { key: "feature:dark-mode", class: "feature", requesters: 3, issue: issue({ number: 42, title: "Dark mode" }), next: "set_status: it has no status yet" },
        { key: "report:token", class: "feature", requesters: 1, issue: null, next: "upsert_issue: it was filed in the dry run only", dry_run_title: "Tokens refused" },
        { key: "app_status:gone", class: "user_fault", issue: issue({ number: 7, state: "open" }), next: "close_issue: its findings are gone" },
      ],
    };
    const { filed, unfiled, themes } = triageLists(triage);
    expect(filed.map((entry) => [entry.key, entry.title, entry.state, entry.open, entry.last_seen])).toEqual([
      ["bot_failures:handler", "A title", "Open", 1, "2026-10-14T10:00:00.000Z"], ["app_status:gone", "A title", "Open", null, null],
    ]);
    expect(unfiled.map((entry) => [entry.key, entry.problem, entry.state])).toEqual([["silent_bot:stopped", "Bot went quiet", "No issue"]]);
    expect(themes.map((entry) => [entry.key, entry.title, entry.requesters, entry.state])).toEqual([["feature:dark-mode", "Dark mode", 3, "Open"], ["report:token", "Tokens refused", 1, "Dry run only"]]);
    // Sorted like the dashboard's other tables: text A to Z first, the newest and largest first otherwise.
    expect(sortRows(themes, nextSort({ key: "requesters", dir: -1 }, "title")).map((entry) => entry.key)).toEqual(["feature:dark-mode", "report:token"]);
  });

  it("names the mode, and none where the agent is off on this node", () => {
    expect([triageMode("on"), triageMode("dry-run"), triageMode("off"), triageMode("off_on_this_node")]).toEqual(["Live", "Dry run", "Writes off", null]);
  });
});
