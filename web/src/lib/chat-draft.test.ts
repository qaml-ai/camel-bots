import { describe, expect, it } from "vitest";
import { type ChatDraft, draftBot, prefill, setAside } from "./chat-draft";

const bots = [
  { id: "m", name: "mochi" },
  { id: "q", name: "quizzy" },
  { id: "m2", name: "mochi-2" },
  { id: "c", name: "clatter" },
];
const [mochi, quizzy, , clatter] = bots;
/** The box after a change: what it holds, as the next change sees it. */
const box = ({ text, kept, generated }: ChatDraft): ChatDraft => ({ text, kept, generated });

describe("the message box when a bot is opened for building", () => {
  it("knows the bot a draft starts with", () => {
    expect(draftBot("@quizzy add a leaderboard", bots)).toEqual(quizzy);
    expect(draftBot("  @mochi-2 hi", bots)).toEqual(bots[2]);
    expect(draftBot("make @mochi roll", bots)).toBeNull();
    expect(draftBot("", bots)).toBeNull();
  });

  it("puts \"@name \" in an empty box, with the caret after it", () => {
    expect(prefill({ text: "", kept: {} }, mochi, bots)).toEqual({ text: "@mochi ", kept: {}, caret: 7, keptFor: null, generated: "@mochi " });
  });

  it("puts the mention in front of a draft about no bot", () => {
    expect(prefill({ text: "make it louder", kept: {} }, mochi, bots)).toMatchObject({ text: "@mochi make it louder", caret: 7, keptFor: null, generated: null });
  });

  it("leaves a draft about the same bot as it is, caret at the end", () => {
    expect(prefill({ text: "@mochi roll more", kept: {} }, mochi, bots)).toMatchObject({ text: "@mochi roll more", caret: null, generated: null });
  });

  it("keeps a draft about another bot for that bot, and brings it back when that bot is built again", () => {
    const first = prefill({ text: "@quizzy add a leaderboard", kept: {} }, mochi, bots);
    expect(first).toEqual({ text: "@mochi ", kept: { q: "@quizzy add a leaderboard" }, caret: 7, keptFor: "quizzy", generated: "@mochi " });
    const back = prefill(box(first), quizzy, bots);
    expect(back).toEqual({ text: "@quizzy add a leaderboard", kept: {}, caret: null, keptFor: null, generated: null });
  });

  it("with a request (Ask camel-builder to fix), replaces the box, keeping what was written for later", () => {
    const ask = "the roll command is failing, can you fix it?";
    expect(prefill({ text: "make it louder", kept: {} }, mochi, bots, ask)).toEqual({ text: `@mochi ${ask}`, kept: { m: "make it louder" }, caret: 7 + ask.length, keptFor: "mochi", generated: `@mochi ${ask}` });
    expect(prefill({ text: "@quizzy hi", kept: {} }, mochi, bots, ask)).toMatchObject({ kept: { q: "@quizzy hi" }, keptFor: "quizzy" });
    // Just the mention: nothing worth keeping.
    expect(prefill({ text: "@mochi", kept: {} }, mochi, bots, ask)).toMatchObject({ kept: {}, keptFor: null });
  });

  it("never keeps the app's own words, untouched, over what the person wrote", () => {
    // Writing about mochi, then Ask to fix on mochi: what was written is kept for mochi.
    const fixing = prefill({ text: "@mochi make it louder", kept: {} }, mochi, bots, "the roll command is failing, can you fix it?");
    expect(fixing).toMatchObject({ kept: { m: "@mochi make it louder" }, keptFor: "mochi" });
    // Then Build quizzy, the request untouched: "make it louder" stays mochi's.
    const building = prefill(box(fixing), quizzy, bots);
    expect(building).toMatchObject({ text: "@quizzy ", kept: { m: "@mochi make it louder" }, keptFor: null });
    expect(prefill(box(building), mochi, bots)).toMatchObject({ text: "@mochi make it louder" });
    // Once the person changes the request, it's theirs: it's kept as any draft is.
    const edited = prefill({ ...box(fixing), text: "@mochi the roll command is failing, and slow" }, quizzy, bots);
    expect(edited).toMatchObject({ kept: { m: "@mochi make it louder\n@mochi the roll command is failing, and slow" }, keptFor: "mochi" });
    // With nothing of the person's for that bot, the request is kept, as it's all there is.
    expect(prefill({ text: "@mochi fix it", kept: {}, generated: "@mochi fix it" }, quizzy, bots)).toMatchObject({ kept: { m: "@mochi fix it" } });
  });

  it("joins a second draft kept for a bot to the first, on a new line, rather than replacing it", () => {
    const second = prefill({ text: "@mochi add stats", kept: { m: "@mochi make it louder" } }, quizzy, bots);
    expect(second).toMatchObject({ kept: { m: "@mochi make it louder\n@mochi add stats" }, keptFor: "mochi" });
    expect(prefill(box(second), mochi, bots)).toMatchObject({ text: "@mochi make it louder\n@mochi add stats" });
    // The same draft again isn't doubled.
    expect(prefill({ text: "@mochi add stats", kept: { m: "@mochi make it louder\n@mochi add stats" } }, quizzy, bots)).toMatchObject({ kept: { m: "@mochi make it louder\n@mochi add stats" }, keptFor: null });
    // As with a request: what was written about this bot joins its kept draft.
    expect(prefill({ text: "louder still", kept: { m: "@mochi make it louder" } }, mochi, bots, "fix it")).toMatchObject({ kept: { m: "@mochi make it louder\nlouder still" } });
    // And Create's setting aside.
    expect(setAside({ text: "@quizzy keep score", kept: { q: "@quizzy add a leaderboard" } }, clatter, bots)).toMatchObject({ kept: { q: "@quizzy add a leaderboard\n@quizzy keep score" }, keptFor: "quizzy" });
  });
});

describe("the message box when a bot just made opens in the chat", () => {
  it("sets aside a draft that @mentions another bot, so the panel shows the new one", () => {
    expect(setAside({ text: "@quizzy add a leaderboard", kept: {} }, clatter, bots)).toEqual({ text: "", kept: { q: "@quizzy add a leaderboard" }, caret: 0, keptFor: "quizzy", generated: null });
    expect(setAside({ text: "make @quizzy louder", kept: {} }, clatter, bots)).toMatchObject({ text: "", kept: { q: "make @quizzy louder" }, keptFor: "quizzy" });
    // Never over the person's own draft for that bot with the app's untouched words.
    expect(setAside({ text: "@quizzy ", kept: { q: "@quizzy keep score" }, generated: "@quizzy " }, clatter, bots)).toMatchObject({ text: "", kept: { q: "@quizzy keep score" }, keptFor: null });
  });

  it("leaves a draft about no bot, or the new one, where it is", () => {
    expect(setAside({ text: "make it louder", kept: {} }, clatter, bots)).toMatchObject({ text: "make it louder", keptFor: null });
    expect(setAside({ text: "@clatter roll", kept: {} }, clatter, bots)).toMatchObject({ text: "@clatter roll", keptFor: null });
    expect(setAside({ text: "", kept: {} }, clatter, bots)).toMatchObject({ text: "", keptFor: null });
  });
});
