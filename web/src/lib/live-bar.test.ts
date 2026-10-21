import { describe, expect, it } from "vitest";
import { liveBar, liveBarSettled } from "./live-bar";

const binding = { guildId: "1", guildName: "Dice Goblins", channelId: "2", channelName: "tavern" };
const bot = (over: Partial<Parameters<typeof liveBar>[0]> = {}) => ({ status: "live" as const, releasedVersion: 2, bindings: [binding], app: null, chatsInDms: false, ...over });

describe("liveBar", () => {
  it("offers Publish while saved changes aren't live", () => {
    expect(liveBar(bot(), { pending: 1, commands: 1 })).toEqual({ text: "has a change not live yet: Discord still runs version 2.", action: "publish" });
    expect(liveBar(bot({ bindings: [] }), { pending: 3, commands: 1 })?.text).toBe("has 3 changes not live yet: Discord still runs version 2.");
  });
  it("offers Publish for a bot never published, once it has a command", () => {
    expect(liveBar(bot({ status: "draft", releasedVersion: null, bindings: [] }), { pending: 0, commands: 2 })?.action).toBe("publish");
    expect(liveBar(bot({ status: "draft", releasedVersion: null, bindings: [] }), { pending: 0, commands: 0 })).toBeNull();
  });
  it("then Add to a channel while it's live in none", () => {
    expect(liveBar(bot({ bindings: [] }), { pending: 0, commands: 1 })).toEqual({ text: "is live, but in no channel, so it answers nobody yet.", action: "add" });
    // One that chats in DMs answers its owner there.
    expect(liveBar(bot({ bindings: [], chatsInDms: true }), { pending: 0, commands: 1 })).toEqual({ text: "works in your DMs with camelBot, but nobody in a server can use it yet.", action: "add" });
  });
  it("says nothing when it's live as saved and in a channel, paused, or its own app isn't ready", () => {
    expect(liveBar(bot(), { pending: 0, commands: 1 })).toBeNull();
    expect(liveBar(bot({ status: "paused" }), { pending: 2, commands: 1 })).toBeNull();
    expect(liveBar(bot({ app: { status: "needs_token" } as never }), { pending: 2, commands: 1 })).toBeNull();
  });
});

describe("liveBarSettled", () => {
  const loading = { versions: false, check: false };
  it("waits for a published bot's versions (changes not live), a never-published one's check (its commands)", () => {
    expect(liveBarSettled(bot(), loading)).toBe(false);
    expect(liveBarSettled(bot(), { versions: true, check: false })).toBe(true);
    expect(liveBarSettled(bot({ status: "draft", releasedVersion: null }), { versions: true, check: false })).toBe(false);
    expect(liveBarSettled(bot({ status: "draft", releasedVersion: null }), { versions: false, check: true })).toBe(true);
  });
  it("has nothing to wait for when there's no bar either way: paused, or its own app not ready", () => {
    expect(liveBarSettled(bot({ status: "paused" }), loading)).toBe(true);
    expect(liveBarSettled(bot({ app: { status: "needs_token" } as never }), loading)).toBe(true);
  });
});
