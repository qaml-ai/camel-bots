import { expect, it, vi } from "vitest";
import { opsBotInsightsSchema } from "../types";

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
