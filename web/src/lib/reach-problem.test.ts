import { describe, expect, it } from "vitest";
import { channelLabel, listed, reachProblem } from "./reach-problem";

const blocked = { guildId: "1", channelId: "11", channelName: "tavern", missing: ["View Channel", "Read Message History"] };
const unheard = { guildId: "1", channelId: "12", channelName: "off-topic", lastAt: "2026-10-11T00:00:00.000Z" };

describe("reachProblem", () => {
  it("is nothing while messages reach it", () => {
    expect(reachProblem(undefined, { reads: true, contentOff: false })).toBeNull();
    expect(reachProblem({ blocked: [], unheard: [] }, { reads: true, contentOff: false })).toBeNull();
  });
  it("puts a channel it can't see first, then one its owner wrote in, then Message Content", () => {
    const reads = { reads: true, contentOff: true };
    expect(reachProblem({ blocked: [blocked], unheard: [unheard] }, reads)).toEqual({ kind: "blocked", channel: { id: "11", name: "tavern" }, missing: blocked.missing });
    expect(reachProblem({ blocked: [], unheard: [unheard] }, reads)).toEqual({ kind: "unheard", channel: { id: "12", guildId: "1", name: "off-topic" } });
    expect(reachProblem({ blocked: [], unheard: [] }, reads)).toEqual({ kind: "content_off" });
    expect(reachProblem(undefined, reads)).toEqual({ kind: "content_off" });
  });
  it("says nothing of messages for a bot whose code doesn't read them, but a channel it can't see", () => {
    const commandsOnly = { reads: false, contentOff: true };
    expect(reachProblem({ blocked: [], unheard: [unheard] }, commandsOnly)).toBeNull();
    expect(reachProblem({ blocked: [blocked], unheard: [] }, commandsOnly)?.kind).toBe("blocked");
  });
});

describe("labels", () => {
  it("names a channel, or says a channel", () => {
    expect(channelLabel("tavern")).toBe("#tavern");
    expect(channelLabel(null)).toBe("a channel");
  });
  it("lists names", () => {
    expect(listed(["View Channel"])).toBe("View Channel");
    expect(listed(["View Channel", "Send Messages", "Read Message History"])).toBe("View Channel, Send Messages and Read Message History");
  });
});
