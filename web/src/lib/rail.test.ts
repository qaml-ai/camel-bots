import { describe, expect, it } from "vitest";
import type { Bot, BotApp } from "@/api/types";
import { railBot } from "./rail";

const mochi: Parameters<typeof railBot>[0] = {
  id: "bot_mochi",
  name: "mochi",
  avatarEmoji: "🎲",
  status: "live",
  releasedVersion: 2,
  draftChanged: true,
  bindings: [{ guildId: "900000000000000002", guildName: "Dice Goblins", channelId: "920000000000000002", channelName: "dice-tower", camelInstalled: true }],
  app: null,
};
const pebble = (patch: Partial<BotApp>): Bot["app"] => ({ id: "1300000000000000077", name: "Pebble", avatarUrl: "https://cdn.example/pebble.png", status: "ready", ...patch });

describe("railBot", () => {
  it("shows a bot on Camel's app by its emoji, with its status", () => {
    expect(railBot(mochi)).toEqual({
      id: "bot_mochi",
      name: "mochi",
      picture: null,
      emoji: "🎲",
      color: "#5865f2",
      dot: "green",
      status: "Live in #dice-tower",
      label: "mochi, Live in #dice-tower",
    });
  });
  it("shows a bot on its own app by that app's picture, or its emoji when the app has none", () => {
    expect(railBot({ ...mochi, app: pebble({}) }).picture).toBe("https://cdn.example/pebble.png");
    expect(railBot({ ...mochi, app: pebble({ avatarUrl: null }) }).picture).toBeNull();
    // A picture uploaded for it on Camel's app isn't its own app's.
    expect(railBot({ ...mochi, picture: "/bot-pictures/b1/abc", app: pebble({ avatarUrl: null }) }).picture).toBeNull();
  });
  it("shows a bot on Camel's app by the picture uploaded for it, else its emoji on its colour", () => {
    expect(railBot({ ...mochi, picture: "/bot-pictures/b1/abc" })).toMatchObject({ picture: "/bot-pictures/b1/abc", emoji: "🎲" });
    expect(railBot({ ...mochi, avatarColor: "#9b59b6" })).toMatchObject({ picture: null, color: "#9b59b6" });
    // An emoji the picker doesn't have (camel-builder picks any) has no colour of its own.
    expect(railBot({ ...mochi, avatarEmoji: "🦖" }).color).toBeNull();
  });
  it("turns yellow when its app needs a new token, and says so", () => {
    expect(railBot({ ...mochi, app: pebble({ status: "needs_token" }) })).toMatchObject({ dot: "yellow", label: "mochi, Needs a new token" });
  });
  it("says, as its page does, where its own app isn't in the server", () => {
    expect(railBot({ ...mochi, app: pebble({}) }, [])).toMatchObject({ dot: "yellow", label: "mochi, Not answering in #dice-tower" });
    expect(railBot({ ...mochi, app: pebble({}) }, ["900000000000000002"])).toMatchObject({ dot: "green", label: "mochi, Live in #dice-tower" });
  });
  it("has no dot for a draft or a paused bot", () => {
    expect(railBot({ ...mochi, status: "draft", releasedVersion: null, bindings: [] })).toMatchObject({ dot: null, label: "mochi, Draft" });
    expect(railBot({ ...mochi, status: "paused" })).toMatchObject({ dot: null, label: "mochi, Paused" });
  });
});
