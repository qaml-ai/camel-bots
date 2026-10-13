import { describe, expect, it } from "vitest";
import {
  appNameProblem, flowSteps, freeColor, freePictures, kindOf, nameFix, nameProblem, PICTURE_COLORS, PICTURE_PALETTE, pictureColor, pictureKey, PICTURES, reachableStep, readsMessages, suggestName, suggestPicture, usedPictures,
} from "./create-flow";

describe("the steps", () => {
  it("are 3 on Camel's app and 4 on your own app", () => {
    expect(flowSteps("camel")).toEqual(["describe", "app", "name"]);
    expect(flowSteps("own")).toEqual(["describe", "app", "connect", "name"]);
  });

  it("never land past what's filled in", () => {
    const empty = { words: "", app: "camel" } as const;
    const described = { words: "Roll dice", app: "camel" } as const;
    expect(reachableStep(undefined, described)).toBe("describe");
    expect(reachableStep("name", empty)).toBe("describe");
    expect(reachableStep("app", { ...empty, words: "   " })).toBe("describe");
    expect(reachableStep("app", described)).toBe("app");
    expect(reachableStep("name", described)).toBe("name");
    // Camel's app has no connect step: back to the choice.
    expect(reachableStep("connect", described)).toBe("app");
    // Your own app: naming waits for a connected app.
    expect(reachableStep("connect", { ...described, app: "own" })).toBe("connect");
    expect(reachableStep("name", { ...described, app: "own" })).toBe("connect");
    expect(reachableStep("name", { ...described, app: "own" }, true)).toBe("name");
  });
});

describe("names on Camel's app", () => {
  const mine = ["mochi", "quizzy", "penny"];

  it("say what's wrong in plain words, only when something is", () => {
    expect(nameProblem("brainy", mine)).toBeNull();
    expect(nameProblem("dice_bot-2", mine)).toBeNull();
    expect(nameProblem("", mine)).toBe("Give it a name.");
    expect(nameProblem("x".repeat(33), mine)).toBe("Use 32 characters or fewer.");
    expect(nameProblem("brainy!", mine)).toMatch(/letters, numbers, - or _/);
    expect(nameProblem("dice bot", mine)).toMatch(/letters, numbers, - or _/);
    expect(nameProblem("camel", mine)).toMatch(/saved for Camel/);
    expect(nameProblem("help", mine)).toMatch(/saved for Camel/);
    expect(nameProblem("quizzy", mine)).toBe("You already have a bot called quizzy.");
  });

  it("offer a fix that works", () => {
    expect(nameFix("Brainy Bot!", mine)).toBe("brainy-bot");
    expect(nameFix("Mochi", mine)).toBe("mochi-2");
    expect(nameFix("quizzy", mine)).toBe("quizzy-2");
    expect(nameFix("camel", mine)).toBe("camel-bot");
    expect(nameFix("!!!", mine)).toBeNull();
    expect(nameFix("brainy", mine)).toBeNull();
    for (const name of ["Brainy Bot!", "Mochi", "quizzy", "camel", "x".repeat(40)]) expect(nameProblem(nameFix(name, mine)!, mine)).toBeNull();
    // Numbered names still fit in 32.
    const long = "a".repeat(32);
    expect(nameFix(long, [long])).toBe(`${"a".repeat(30)}-2`);
  });

  it("are suggested from what it should do, avoiding your bots' names", () => {
    expect(kindOf("Roll dice for our D&D group")).toBe("dice");
    expect(kindOf("Post a trivia question")).toBe("trivia");
    expect(kindOf("Welcome new members")).toBe("welcome");
    expect(kindOf("Share a fun fact")).toBe("facts");
    expect(kindOf("Something else")).toBe("hello");
    // Whole words only.
    expect(kindOf("Remind us when payroll is due")).toBe("hello");
    expect(kindOf("Post the rules for newcomers")).toBe("welcome");
    expect(suggestName("Roll dice for our D&D group", [])).toBe("mochi");
    expect(suggestName("Roll dice for our D&D group", mine)).toBe("clatter");
    expect(suggestName("Roll dice", ["mochi", "clatter", "nat"])).toBe("mochi-2");
    // One it was asked to have.
    expect(suggestName("A dice bot called Ziggy for my server", [])).toBe("ziggy");
    expect(suggestName("A dice bot called “Ziggy Stardust”, that rolls", [])).toBe("ziggy-stardust");
    expect(suggestName('A bot named "Dice Goblin"', [])).toBe("dice-goblin");
    expect(suggestName("A dice bot called Ziggy", ["ziggy"])).toBe("ziggy-2");
    // A name Camel keeps gets -bot, as the server makes names.
    expect(suggestName("A bot named camel", [])).toBe("camel-bot");
    expect(suggestName("A bot named camel", ["camel-bot"])).toBe("camel-bot-2");
    for (const words of ["Roll dice", "Trivia night", "hi", "named HELP"]) expect(nameProblem(suggestName(words, mine), mine)).toBeNull();
  });
});

describe("pictures", () => {
  const used = (...pictures: Array<[string, string?]>) => pictures.map(([emoji, color]) => pictureKey(emoji, color));

  it("are an emoji on a colour: each emoji's own by default, and the same emoji on another colour is another picture", () => {
    expect(PICTURES.length).toBeGreaterThanOrEqual(30);
    expect(freePictures([])).toEqual(PICTURES.map((emoji) => ({ emoji, color: PICTURE_COLORS[emoji] })));
    expect(pictureKey("🎲")).toBe(pictureKey("🎲", "#5865f2"));
    expect(pictureKey("🎲", "#9b59b6")).not.toBe(pictureKey("🎲"));
    // Not one of the emoji to pick (camel-builder can pick any): no colour of its own.
    expect(pictureColor("🦖")).toBeNull();
    expect(pictureColor("🦖", "#c0392b")).toBe("#c0392b");
  });

  it("taken by another of your bots, show on the next colour free with them; one on every colour is left out", () => {
    const free = freePictures(used(["🎲"], ["🎲", "#9b59b6"], ["🧠", "#9b59b6"]));
    // 🎲 on its own colour (indigo) and on the next (purple) are taken: pink. 🧠 on purple is taken, but on its own it's free.
    expect(free.find((picture) => picture.emoji === "🎲")).toEqual({ emoji: "🎲", color: "#e0457b" });
    expect(free.find((picture) => picture.emoji === "🧠")).toEqual({ emoji: "🧠", color: PICTURE_COLORS["🧠"] });
    expect(freeColor("👋", used(...PICTURE_PALETTE.map(({ color }): [string, string] => ["👋", color])))).toBeNull();
    expect(freePictures(used(...PICTURE_PALETTE.map(({ color }): [string, string] => ["👋", color]))).some((picture) => picture.emoji === "👋")).toBe(false);
  });

  it("suggest the kind's own when it's free, else the first emoji free on its own colour", () => {
    expect(suggestPicture("Roll dice", [])).toEqual({ emoji: "🎲", color: "#5865f2" });
    expect(suggestPicture("Roll dice", used(["🎲"], ["🧠"], ["👋"]))).toEqual({ emoji: "💡", color: PICTURE_COLORS["💡"] });
    // The dice on another colour doesn't take the dice on its own.
    expect(suggestPicture("Roll dice", used(["🎲", "#c0392b"])).emoji).toBe("🎲");
    expect(suggestPicture("Something else", [])).toEqual({ emoji: "🤖", color: PICTURE_COLORS["🤖"] });
  });

  it("your bots show: their emoji on their colour, unless they show a picture of their own", () => {
    const bot = (avatarEmoji: string, extra: { avatarColor?: string | null; picture?: string | null; app?: { avatarUrl: string | null } | null } = {}) => ({ avatarEmoji, ...extra });
    expect(usedPictures([bot("🎲"), bot("🧠", { avatarColor: "#9b59b6" }), bot("👋", { picture: "/bot-pictures/b1/abc" }), bot("💡", { app: { avatarUrl: "https://cdn/x.png" } }), bot("🐙", { app: { avatarUrl: null } })]))
      .toEqual([pictureKey("🎲"), pictureKey("🧠", "#9b59b6"), pictureKey("🐙")]);
  });

  it("are drawn on the colours to pick from: every emoji's own is one of them", () => {
    const colors = PICTURE_PALETTE.map(({ color }) => color);
    for (const emoji of PICTURES) expect(colors).toContain(PICTURE_COLORS[emoji]);
  });
});

describe("your own app", () => {
  it("takes a name by Discord's rule: 2 to 32 characters, any case or spaces", () => {
    expect(appNameProblem("Trivia Pal")).toBeNull();
    expect(appNameProblem("  Q  ")).toBe("Use at least 2 characters.");
    expect(appNameProblem("x".repeat(33))).toBe("Use 32 characters or fewer.");
  });

  it("needs Message Content only for a bot that reads ordinary messages", () => {
    expect(readsMessages("Roll dice for our D&D group")).toBe(false);
    expect(readsMessages("Post a trivia question when asked")).toBe(false);
    expect(readsMessages("Post a trivia question, and chat with people")).toBe(true);
    expect(readsMessages("Reply whenever someone says good morning")).toBe(true);
    expect(readsMessages("Read every message and answer questions about our rules")).toBe(true);
    expect(readsMessages("Listen for the word pizza")).toBe(true);
    // Sending messages isn't reading them.
    expect(readsMessages("Post a daily message")).toBe(false);
    expect(readsMessages("Send a message every morning with the weather")).toBe(false);
    expect(readsMessages("Keep our server tidy")).toBe(false);
  });

  it("never takes a bot token as a name: names are public", () => {
    const token = "MTMwMDAwMDAwMDAwMDAwMDA0Mg.GmOcK1.mockSecretPartOfTheTokenDoNotU";
    expect(appNameProblem(token)).toMatch(/looks like a bot token/);
    expect(nameProblem(token, [])).toMatch(/looks like a bot token/);
    // And no fix made from it.
    expect(nameFix(token, [])).toBeNull();
  });

  it("has a colour for every preset, for the picture Discord gets", () => {
    for (const emoji of PICTURES) expect(PICTURE_COLORS[emoji]).toMatch(/^#[0-9a-f]{6}$/);
  });
});
