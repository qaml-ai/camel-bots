import { expect, it, vi } from "vitest";
import { opsBlockersSchema, opsBotInsightsSchema, opsReportSchema, opsSpendSchema } from "../types";

// The mock's person on the team (`?mockOps=team`), read when the module loads.
vi.stubGlobal("window", { location: { search: "?mockOps=team" } });
const { mockOps } = await import("./ops");
const ops = mockOps(async () => {});

it("profiles the mock's published bots as bot_insights answers them: every category, and a rare needs-a-look", async () => {
  const insights = opsBotInsightsSchema.parse(await ops.botInsights());
  const published = (await ops.bots()).filter((bot) => bot.live_version !== null);
  expect(insights.rows.map((row) => row.id).sort()).toEqual(published.map((bot) => bot.id).sort());
  const categories = new Set(insights.rows.map((row) => row.category));
  for (const category of ["moderation", "staff", "roleplay", "support", "economy", "games", "ai_chat", "community", "utility", "starter", "other"]) expect(categories).toContain(category);
  const review = insights.rows.filter((row) => row.risk === "review");
  expect(review.length).toBeGreaterThan(0);
  expect(review.length / insights.rows.length).toBeLessThan(0.1);
  // Needs a look first; then refused, failed, not yet profiled and stale ones are all there.
  expect(insights.rows[0].risk).toBe("review");
  expect(insights.rows.map((row) => row.status)).toEqual(expect.arrayContaining(["done", "refused", "failed", null]));
  expect(insights.rows.some((row) => row.stale && row.profiled_version !== null)).toBe(true);
  // A failed try shows the insight before it, stale, as the server does.
  const failed = insights.rows.find((row) => row.status === "failed")!;
  expect([failed.stale, failed.category !== null, failed.profiled_version !== null]).toEqual([true, true, true]);
  for (const row of insights.rows) expect((row.summary ?? "").length).toBeLessThanOrEqual(140);
  expect(insights.summary.cap_usd).toBe(20);

  expect((await ops.botInsights({ category: "games" })).rows.every((row) => row.category === "games")).toBe(true);
  expect((await ops.botInsights({ risk: "review" })).rows).toEqual(review);
});

it("answers spend as the tool does: each dollar in one part, the team apart unless counted in, this month's days the health figure", async () => {
  const health = await ops.health();
  for (const team of [false, true]) {
    const spend = opsSpendSchema.parse(await ops.spend(30, team));
    expect(spend.rows).toHaveLength(30);
    for (const row of spend.rows) {
      const parts = row.builder_usd + row.previews_usd + row.bots_usd + row.profiler_usd + (row.team_usd ?? 0) + (row.other_usd ?? 0) - (row.over_usd ?? 0);
      expect(parts).toBeCloseTo(row.camelrun_usd!, 2);
    }
    expect(spend.people!.some((person) => person.team)).toBe(team);
    expect(spend.bots!.some((bot) => bot.team)).toBe(team);
    expect(spend.rows.some((row) => (row.team_usd ?? 0) > 0)).toBe(!team);
    expect(spend.summary.month_spent_usd).toBe(health.summary.camelrun_spent_usd);
  }
  // The days kept are the same, whatever the window.
  const week = await ops.spend(7, false), month = await ops.spend(30, false);
  expect(week.rows).toEqual(month.rows.slice(-7));
});

it("answers blockers and reports as the tools do: outside people only, each window added up by person and by day", async () => {
  const users = await ops.users();
  const team = new Set(users.filter((user) => user.team).map((user) => user.id));
  for (const days of [7, 14]) {
    const blockers = opsBlockersSchema.parse(await ops.blockers(days));
    expect(blockers.days).toHaveLength(days);
    expect(blockers.rows.some((row) => team.has(row.id))).toBe(false);
    // Each kind's days add up to its people's.
    for (const kind of ["budget", "tool_errors", "turn_errors", "refusals", "reports"] as const) {
      expect(blockers.days.reduce((sum, day) => sum + day[kind], 0)).toBe(blockers.rows.reduce((sum, row) => sum + row[kind], 0));
    }
    // Own apps to fix are the users' own, whatever the window.
    const apps = users.filter((user) => !user.team).flatMap((user) => user.own_apps).filter((app) => app.status === "needs_token").length;
    expect(blockers.rows.reduce((sum, row) => sum + row.apps_need_token, 0)).toBe(apps);
    expect(blockers.bots.every((bot) => bot.events >= bot.failed)).toBe(true);
  }
  expect((await ops.blockers(14)).rows.length).toBeGreaterThan((await ops.blockers(7)).rows.length);
  // The chart's days alone are the same days; the bots past the line, the others counted.
  expect(await ops.blockerDays(14)).toEqual((await ops.blockers(14)).days);
  const { bots, bots_below } = await ops.blockers(7);
  expect(bots.every((bot) => bot.failed >= 5 && bot.failed / bot.events >= 0.1)).toBe(true);
  expect([bots.length, bots_below > 0]).toEqual([1, true]);
  // The reports tool answers the team's too (the page leaves them out); a week, or more.
  const reports = (await ops.reports(7)).map((report) => opsReportSchema.parse(report));
  expect(reports.some((report) => team.has(report.user_id ?? ""))).toBe(true);
  expect((await ops.reports(30)).length).toBeGreaterThan(reports.length);
});
