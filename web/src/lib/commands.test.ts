import { describe, expect, it } from "vitest";
import type { BotApp } from "@/api/types";
import { commandText } from "./commands";

const pebble: BotApp = { id: "1300000000000000001", name: "Pebble", avatarUrl: null, status: "ready" };

describe("commandText", () => {
  it("puts a bot's commands under its name on Camel's app", () => {
    expect(commandText({ name: "mochi", app: null }, "roll")).toBe("/mochi roll");
  });
  it("makes them top-level on the bot's own app", () => {
    expect(commandText({ name: "Pebble", app: pebble }, "roll")).toBe("/roll");
  });
  it("is always lowercase", () => {
    expect(commandText({ name: "Mochi", app: null }, "Roll")).toBe("/mochi roll");
    expect(commandText({ name: "Pebble", app: pebble }, "Trivia")).toBe("/trivia");
  });
  it("uses the name as Discord takes it on Camel's app", () => {
    expect(commandText({ name: "Dicey Bot", app: null }, " roll ")).toBe("/dicey-bot roll");
  });
});
