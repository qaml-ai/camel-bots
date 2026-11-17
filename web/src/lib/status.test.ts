import { describe, expect, it } from "vitest";
import type { BotApp, Binding } from "@/api/types";
import { statusLine } from "./status";

const channel = (name: string): Binding => ({ guildId: "900000000000000001", guildName: "Dice Goblins", channelId: "910000000000000001", channelName: name, camelInstalled: true });
const pebble = (status: BotApp["status"]): BotApp => ({ id: "1300000000000000001", name: "Pebble", avatarUrl: null, status });
type StatusBot = Parameters<typeof statusLine>[0];
const bot = (patch: Partial<StatusBot> = {}): StatusBot => ({
  status: "live",
  bindings: [channel("dice-tower")],
  releasedVersion: 2,
  draftChanged: false,
  app: null,
  ...patch,
});

describe("statusLine", () => {
  it("says where a live bot is, with a green dot", () => {
    expect(statusLine(bot())).toEqual({ text: "Live in #dice-tower", dot: "green", changes: null });
    expect(statusLine(bot({ bindings: [channel("dice-tower"), channel("general"), channel("tavern")] })).text).toBe("Live in #dice-tower +2");
    expect(statusLine(bot({ bindings: [] })).text).toBe("Live");
  });
  it("shows a bot whose latest event failed as live: it's still answering", () => {
    expect(statusLine(bot({ status: "error" }))).toEqual({ text: "Live in #dice-tower", dot: "green", changes: null });
  });
  it("has no dot when paused or a draft", () => {
    expect(statusLine(bot({ status: "paused" }))).toEqual({ text: "Paused", dot: null, changes: null });
    expect(statusLine(bot({ status: "draft", releasedVersion: null, draftChanged: true, bindings: [] }))).toEqual({ text: "Draft", dot: null, changes: null });
  });
  it("says a banned bot is banned by the team, before anything else, with no dot and no unpublished changes", () => {
    expect(statusLine(bot({ status: "paused", banned: true }))).toEqual({ text: "Banned by the camelBots team.", dot: null, changes: null });
    expect(statusLine(bot({ status: "paused", banned: true, draftChanged: true, app: pebble("needs_token") }), [])).toEqual({ text: "Banned by the camelBots team.", dot: null, changes: null });
  });
  it("mentions unpublished changes only when a published bot's draft changed", () => {
    expect(statusLine(bot({ draftChanged: true })).changes).toBe("Unpublished changes");
    expect(statusLine(bot({ status: "paused", draftChanged: true })).changes).toBe("Unpublished changes");
    // The API says a never-published draft has changed; there's nothing in Discord to differ from.
    expect(statusLine(bot({ status: "draft", releasedVersion: null, draftChanged: true })).changes).toBeNull();
  });
  it("turns yellow when its own app needs a new token, or is turned off", () => {
    expect(statusLine(bot({ app: pebble("needs_token") }))).toEqual({ text: "Needs a new token", dot: "yellow", changes: null });
    expect(statusLine(bot({ app: pebble("needs_token"), status: "paused", draftChanged: true }))).toEqual({ text: "Needs a new token", dot: "yellow", changes: "Unpublished changes" });
    expect(statusLine(bot({ app: pebble("disabled") }))).toEqual({ text: "Discord app turned off", dot: "yellow", changes: null });
    expect(statusLine(bot({ app: pebble("ready") }))).toEqual({ text: "Live in #dice-tower", dot: "green", changes: null });
  });
  it("says where its own app can't answer, once its servers are known", () => {
    const tavern: Binding = { guildId: "900000000000000002", guildName: "Dice Goblins", channelId: "920000000000000001", channelName: "tavern", camelInstalled: true };
    const two = bot({ app: pebble("ready"), bindings: [channel("dice-tower"), tavern] });
    expect(statusLine(two, ["900000000000000001"])).toEqual({ text: "Not answering in #tavern", dot: "yellow", changes: null });
    expect(statusLine(two, [])).toEqual({ text: "Not answering in #dice-tower +1", dot: "yellow", changes: null });
    expect(statusLine(two, ["900000000000000001", "900000000000000002"])).toEqual({ text: "Live in #dice-tower +1", dot: "green", changes: null });
    expect(statusLine(two)).toEqual({ text: "Live in #dice-tower +1", dot: "green", changes: null });
    // On Camel's app, or paused, its servers don't change what it says.
    expect(statusLine(bot(), [])).toEqual({ text: "Live in #dice-tower", dot: "green", changes: null });
    expect(statusLine(bot({ app: pebble("ready"), status: "paused" }), []).text).toBe("Paused");
  });
  it("names a place of its own, and counts each server other people added it to with its link as one more", () => {
    const theirs = (guildId: string, channelId: string): Binding => ({ guildId, guildName: "Night Owls", channelId, channelName: "general", other: true });
    // Someone else's server comes first in its list (its id sorts lower), with two channels there: one server more.
    const owls = [theirs("890000000000000001", "890000000000000002"), theirs("890000000000000001", "890000000000000003")];
    const tea = theirs("880000000000000001", "880000000000000002");
    expect(statusLine(bot({ bindings: [...owls, channel("dice-tower")] }))).toEqual({ text: "Live in #dice-tower +1", dot: "green", changes: null });
    expect(statusLine(bot({ bindings: [tea, ...owls, channel("dice-tower"), channel("general")] })).text).toBe("Live in #dice-tower +3");
    // In other people's servers only: there is no place of its own to name.
    expect(statusLine(bot({ bindings: [owls[0]] }))).toEqual({ text: "Live in 1 other server", dot: "green", changes: null });
    expect(statusLine(bot({ bindings: [tea, ...owls] })).text).toBe("Live in 2 other servers");
  });
});
