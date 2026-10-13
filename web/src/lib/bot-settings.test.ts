import { describe, expect, it } from "vitest";
import type { BotApp } from "@/api/types";
import { handleProblem, howToUse, switchPlan } from "./bot-settings";

const pebble: BotApp = { id: "1300000000000000077", name: "Pebble", avatarUrl: null, status: "ready" };
const dicey: BotApp = { id: "1300000000000000078", name: "Dicey Bot", avatarUrl: null, status: "ready" };

describe("howToUse", () => {
  const reads = { reads: true, content: true };
  it("on Camel's app: its commands under its name, and its name first", () => {
    expect(howToUse({ name: "mochi", app: null }, "roll", reads)).toEqual({
      lines: [
        { text: "/mochi roll", note: "its commands" },
        { text: "mochi, roll", note: "say its name first, anywhere in those servers" },
      ],
      nameNeedsContent: null,
      replies: true,
    });
  });
  it("on its own app: top-level commands, a mention, and the app's name with a comma", () => {
    expect(howToUse({ name: "dicey-bot", app: dicey }, "roll", reads).lines).toEqual([
      { text: "/roll", note: "its commands" },
      { text: "@Dicey Bot roll", note: "mention it, anywhere it's in" },
      { text: "Dicey Bot, roll", note: "or say its name first" },
    ]);
  });
  it("on its own app without Message Content: only what reaches it, and what turning it on adds", () => {
    expect(howToUse({ name: "dicey-bot", app: dicey }, "roll", { reads: true, content: false })).toEqual({
      lines: [
        { text: "/roll", note: "its commands" },
        { text: "@Dicey Bot roll", note: "mention it, anywhere it's in" },
      ],
      nameNeedsContent: "Dicey Bot, roll",
      replies: true,
    });
  });
  it("a bot that doesn't read messages: just its commands", () => {
    expect(howToUse({ name: "mochi", app: null }, "roll", { reads: false, content: true })).toEqual({ lines: [{ text: "/mochi roll", note: "its commands" }], nameNeedsContent: null, replies: false });
    expect(howToUse({ name: "dicey-bot", app: dicey }, "roll", { reads: false, content: false }).lines).toEqual([{ text: "/roll", note: "its commands" }]);
  });
  it("without commands yet, just its name", () => {
    expect(howToUse({ name: "penny", app: null }, null, reads).lines).toEqual([{ text: "penny, hi", note: "say its name first, anywhere in those servers" }]);
  });
});

describe("handleProblem", () => {
  it("says nothing for a good name, or one that becomes good", () => {
    expect(handleProblem("mochi-two", ["quizzy"])).toBeNull();
    expect(handleProblem("Mochi Two", ["quizzy"])).toBeNull();
    expect(handleProblem("", ["quizzy"])).toBeNull();
  });
  it("says what's wrong when it is", () => {
    expect(handleProblem("!!!", [])).toBe("Use letters, digits, - or _.");
    expect(handleProblem("Help", [])).toBe("help is one of Camel's own words. Pick another name.");
    expect(handleProblem("quizzy", ["quizzy"])).toBe("You already have a bot called quizzy.");
  });
  it("says a known bot's name can't be used, and suggests none", () => {
    expect(handleProblem("MEE6", [])).toBe("mee6 is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one.");
    expect(handleProblem("Carl Bot", [])).toBe("carl-bot is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one.");
    expect(handleProblem("system", [])).toBe("system is a name Discord uses for itself. Pick another.");
    expect(handleProblem("dynamo", [])).toBeNull();
    // The name it has already stays, however it's written.
    expect(handleProblem("Dyno_", [], "dyno")).toBeNull();
    expect(handleProblem("wick", [], "dyno")).toMatch(/^wick is already a well-known Discord bot/);
  });
});

describe("switchPlan", () => {
  it("to its own app: named after the app, replies from it, top-level commands", () => {
    expect(switchPlan({ name: "mochi", app: null }, pebble, "roll", ["quizzy"])).toEqual({
      name: "pebble",
      renamed: true,
      from: "camel",
      to: "Pebble",
      command: { before: "/mochi roll", after: "/roll" },
    });
    expect(switchPlan({ name: "mochi", app: null }, dicey, "roll", ["dicey-bot"]).name).toBe("dicey-bot-2");
  });
  it("back to Camel's app: it keeps its name, and its commands go under it", () => {
    expect(switchPlan({ name: "pebble", app: pebble }, null, "poll", [])).toEqual({
      name: "pebble",
      renamed: false,
      from: "Pebble",
      to: "camel",
      command: { before: "/poll", after: "/pebble poll" },
    });
  });
  it("from one of its apps to another: its commands don't change, so there's nothing to say about them", () => {
    expect(switchPlan({ name: "pebble", app: pebble }, dicey, "roll", [])).toMatchObject({ name: "dicey-bot", renamed: true, from: "Pebble", to: "Dicey Bot", command: null });
    expect(switchPlan({ name: "pebble", app: pebble }, dicey, null, []).command).toBeNull();
  });
});
