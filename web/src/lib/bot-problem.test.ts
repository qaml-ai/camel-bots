import { describe, expect, it } from "vitest";
import type { Binding, BotApp, BotBudget } from "@/api/types";
import { botProblem, notAddedNames, stillWaiting, tokenResetSoon, WAIT_MS } from "./bot-problem";

const channel = (guildId: string, guildName: string, channelName = "general"): Binding => ({ guildId, guildName, channelId: `${guildId}-${channelName}`, channelName, camelInstalled: true });
const app = (status: BotApp["status"]): BotApp => ({ id: "1300000000000000077", name: "Pebble", avatarUrl: null, status });
type ProblemBot = Parameters<typeof botProblem>[0];
const bot = (patch: Partial<ProblemBot> = {}): ProblemBot => ({ status: "live", app: null, bindings: [channel("1", "Dice Goblins")], ...patch });

const budget = (patch: Partial<BotBudget> = {}): BotBudget => ({
  dailyUsd: 1, isDefault: true, usedUsd: 1.01, leftUsd: 0, defaultUsd: 1, maxUsd: 5, owner: { usedUsd: 1.01, maxUsd: 20 },
  resetsAt: "2026-10-13T00:00:00.000Z", stopped: "bot", usesAi: true, ...patch,
});

describe("botProblem", () => {
  it("says when its AI stopped for today's budget, after what stops it answering at all", () => {
    expect(botProblem(bot(), undefined, budget())).toEqual({ kind: "ai_budget", budget: budget() });
    expect(botProblem(bot({ status: "paused" }), undefined, budget())).toEqual({ kind: "paused" });
    expect(botProblem(bot(), undefined, budget({ stopped: null, leftUsd: 0.5, usedUsd: 0.5 }))).toBeNull();
    // A bot that doesn't use AI shows nothing about it.
    expect(botProblem(bot(), undefined, budget({ usesAi: false }))).toBeNull();
    expect(botProblem(bot({ notAddedChannels: [{ channelId: "c", channelName: "x", failures: 2, lastAt: "2026-10-12T00:00:00.000Z" }] }), undefined, budget())).toMatchObject({ kind: "ai_budget" });
  });
  it("is nothing for a bot that's answering", () => {
    expect(botProblem(bot())).toBeNull();
    expect(botProblem(bot({ app: app("ready") }), ["1"])).toBeNull();
    expect(botProblem(bot({ status: "draft", bindings: [] }))).toBeNull();
  });
  it("puts its app's token first, then its app being off, then a pause", () => {
    expect(botProblem(bot({ app: app("needs_token"), status: "paused" }), [])).toEqual({ kind: "token", app: "Pebble" });
    expect(botProblem(bot({ app: app("disabled"), status: "paused" }), [])).toEqual({ kind: "app_off", app: "Pebble" });
    expect(botProblem(bot({ status: "paused" }))).toEqual({ kind: "paused" });
    expect(botProblem(bot({ app: app("ready"), status: "paused" }), [])).toEqual({ kind: "paused" });
  });
  it("lists the servers with its channels that its own app isn't in yet, once they're known", () => {
    const bindings = [channel("1", "Dice Goblins", "tavern"), channel("1", "Dice Goblins", "dice-tower"), channel("2", "Cozy Corner"), channel("3", "Study Hall")];
    expect(botProblem(bot({ app: app("ready"), bindings }), ["2"])).toEqual({
      kind: "not_in_server",
      app: "Pebble",
      servers: [{ id: "1", name: "Dice Goblins" }, { id: "3", name: "Study Hall" }],
    });
    expect(botProblem(bot({ app: app("ready"), bindings }))).toBeNull();
    // On Camel's app, adding it to a server happens with its channels.
    expect(botProblem(bot({ bindings }), [])).toBeNull();
  });
});

describe("botProblem: channels it isn't added to", () => {
  const tried = (channelId: string, channelName: string | null, failures: number) => ({ channelId, channelName, failures, lastAt: "2026-10-10T00:00:00Z" });

  it("names the channels its code tried, after every other problem", () => {
    const notAdded = [tried("201", "verify-logs", 5), tried("202", null, 1)];
    expect(botProblem(bot({ notAddedChannels: notAdded }))).toEqual({ kind: "not_added", channels: [{ id: "201", name: "verify-logs" }, { id: "202", name: null }], failures: 6 });
    expect(botProblem(bot({ status: "paused", notAddedChannels: notAdded }))?.kind).toBe("paused");
    expect(botProblem(bot({ app: app("ready"), notAddedChannels: notAdded }), [])?.kind).toBe("not_in_server");
    expect(botProblem(bot({ app: app("ready"), notAddedChannels: notAdded }), ["1"])?.kind).toBe("not_added");
    expect(botProblem(bot({ notAddedChannels: [] }))).toBeNull();
  });

  it("says the channels by name, or as a channel when the app can't see it", () => {
    expect(notAddedNames([{ name: "verify-logs" }])).toBe("#verify-logs");
    expect(notAddedNames([{ name: "logs" }, { name: null }, { name: "mod" }])).toBe("#logs, a channel and #mod");
  });
});

describe("stillWaiting", () => {
  const since = Date.parse("2026-10-08T12:00:00Z");
  const wait = { ids: ["dice-goblins", "study-hall"], since };
  it("is nothing without a wait", () => {
    expect(stillWaiting(null, [], since)).toEqual([]);
  });
  it("is the servers not in the app's yet, including before they're known", () => {
    expect(stillWaiting(wait, undefined, since)).toEqual(["dice-goblins", "study-hall"]);
    expect(stillWaiting(wait, ["study-hall"], since + 10_000)).toEqual(["dice-goblins"]);
    expect(stillWaiting(wait, ["study-hall", "dice-goblins"], since + 10_000)).toEqual([]);
  });
  it("gives up after a few minutes", () => {
    expect(stillWaiting(wait, [], since + WAIT_MS - 1)).toEqual(["dice-goblins", "study-hall"]);
    expect(stillWaiting(wait, [], since + WAIT_MS)).toEqual([]);
  });
});

describe("tokenResetSoon", () => {
  it("explains a token refused within the hour, with the steps, and says nothing otherwise", () => {
    expect(tokenResetSoon("Pebble", 4)).toMatch(/^Discord stopped accepting Pebble's token 4 minutes after you added it\. That happens when Reset Token is clicked again/);
    expect(tokenResetSoon("Pebble", 0)).toMatch(/token right after you added it/);
    expect(tokenResetSoon("Pebble", 1)).toMatch(/a minute after/);
    expect(tokenResetSoon("Pebble", 60)).toMatch(/Click Reset Token once|click Reset Token once/);
    expect(tokenResetSoon("Pebble", 61)).toBeNull();
    expect(tokenResetSoon("Pebble", undefined)).toBeNull();
  });
});
