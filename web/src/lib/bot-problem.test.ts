import { describe, expect, it } from "vitest";
import type { Binding, BotApp } from "@/api/types";
import { botProblem, notAddedNames, stillWaiting, tokenResetSoon, WAIT_MS } from "./bot-problem";

const channel = (guildId: string, guildName: string, channelName = "general"): Binding => ({ guildId, guildName, channelId: `${guildId}-${channelName}`, channelName, camelInstalled: true });
const app = (status: BotApp["status"]): BotApp => ({ id: "1300000000000000077", name: "Pebble", avatarUrl: null, status });
type ProblemBot = Parameters<typeof botProblem>[0];
const bot = (patch: Partial<ProblemBot> = {}): ProblemBot => ({ status: "live", app: null, bindings: [channel("1", "Dice Goblins")], ...patch });

describe("botProblem", () => {
  it("is nothing for a bot that's answering", () => {
    expect(botProblem(bot())).toBeNull();
    expect(botProblem(bot({ app: app("ready") }), ["1"])).toBeNull();
    expect(botProblem(bot({ status: "draft", bindings: [] }))).toBeNull();
  });
  it("puts its app's token first, then its app being off, then a pause", () => {
    expect(botProblem(bot({ app: app("deleted"), status: "paused" }), [])).toEqual({ kind: "deleted", app: "Pebble" });
    expect(botProblem(bot({ app: { ...app("deleted"), messages: "not arriving", problem: "gone" } }), [])).toEqual({ kind: "deleted", app: "Pebble" });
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

describe("botProblem: commands and buttons that don't reach it", () => {
  const ready = (patch: Partial<BotApp>): BotApp => ({ ...app("ready"), messages: "arriving", ...patch });
  it("says why, with the portal page when the fix is its owner's, after a lost connection and before a pause", () => {
    const portal = "https://discord.com/developers/applications/1300000000000000077/information";
    expect(botProblem(bot({ app: ready({ commandsProblem: "It sends them elsewhere.", commandsFixUrl: portal }), status: "paused" }), ["1"]))
      .toEqual({ kind: "commands", app: "Pebble", detail: "It sends them elsewhere.", fixUrl: portal });
    expect(botProblem(bot({ app: ready({ commandsProblem: "Discord didn't take them." }) }), ["1"])).toEqual({ kind: "commands", app: "Pebble", detail: "Discord didn't take them.", fixUrl: null });
    expect(botProblem(bot({ app: ready({ commandsProblem: "x", messages: "not arriving", problem: "down" }) }), ["1"])?.kind).toBe("disconnected");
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
