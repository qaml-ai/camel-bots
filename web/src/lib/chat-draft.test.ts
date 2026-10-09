import { describe, expect, it } from "vitest";
import { draftBot, prefill } from "./chat-draft";

const bots = [
  { id: "m", name: "mochi" },
  { id: "q", name: "quizzy" },
  { id: "m2", name: "mochi-2" },
];
const [mochi, quizzy] = bots;

describe("the message box when a bot is opened for building", () => {
  it("knows the bot a draft starts with", () => {
    expect(draftBot("@quizzy add a leaderboard", bots)).toEqual(quizzy);
    expect(draftBot("  @mochi-2 hi", bots)).toEqual(bots[2]);
    expect(draftBot("make @mochi roll", bots)).toBeNull();
    expect(draftBot("", bots)).toBeNull();
  });

  it("puts \"@name \" in an empty box, with the caret after it", () => {
    expect(prefill({ text: "", kept: {} }, mochi, bots)).toEqual({ text: "@mochi ", kept: {}, caret: 7, keptFor: null });
  });

  it("puts the mention in front of a draft about no bot", () => {
    expect(prefill({ text: "make it louder", kept: {} }, mochi, bots)).toMatchObject({ text: "@mochi make it louder", caret: 7, keptFor: null });
  });

  it("leaves a draft about the same bot as it is, caret at the end", () => {
    expect(prefill({ text: "@mochi roll more", kept: {} }, mochi, bots)).toMatchObject({ text: "@mochi roll more", caret: null });
  });

  it("keeps a draft about another bot for that bot, and brings it back when that bot is built again", () => {
    const first = prefill({ text: "@quizzy add a leaderboard", kept: {} }, mochi, bots);
    expect(first).toEqual({ text: "@mochi ", kept: { q: "@quizzy add a leaderboard" }, caret: 7, keptFor: "quizzy" });
    const back = prefill(first, quizzy, bots);
    expect(back).toEqual({ text: "@quizzy add a leaderboard", kept: {}, caret: null, keptFor: null });
  });

  it("with a request (Ask camel-builder to fix), replaces the box, keeping what was written for later", () => {
    const ask = "the roll command is failing, can you fix it?";
    expect(prefill({ text: "make it louder", kept: {} }, mochi, bots, ask)).toEqual({ text: `@mochi ${ask}`, kept: { m: "make it louder" }, caret: 7 + ask.length, keptFor: "mochi" });
    expect(prefill({ text: "@quizzy hi", kept: {} }, mochi, bots, ask)).toMatchObject({ kept: { q: "@quizzy hi" }, keptFor: "quizzy" });
    // Just the mention: nothing worth keeping.
    expect(prefill({ text: "@mochi", kept: {} }, mochi, bots, ask)).toMatchObject({ kept: {}, keptFor: null });
  });
});
