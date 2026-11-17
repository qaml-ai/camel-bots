import { KNOWN_NAMES } from "@shared/known-names";
import { describe, expect, it } from "vitest";
import {
  appNameProblem, flowSteps, forgetWords, freeColor, keepWords, keptWords, freePictures, isKnownName, KINDS, kindOf, nameFix, nameProblem, PICTURE_COLORS, PICTURE_PALETTE, pictureColor, pictureKey, PICTURES, reachableStep, readsMessages, suggestName, suggestPicture, usedPictures,
} from "./create-flow";

describe("the steps", () => {
  it("always require connecting an app, including a stale shared-app draft", () => {
    expect(flowSteps("camel")).toEqual(["describe", "app", "connect", "name"]);
    expect(flowSteps("own")).toEqual(["describe", "app", "connect", "name"]);
  });

  it("never land past what's filled in", () => {
    const empty = { words: "", app: "camel" } as const;
    const described = { words: "Roll dice", app: "camel" } as const;
    expect(reachableStep(undefined, described)).toBe("describe");
    expect(reachableStep("name", empty)).toBe("describe");
    expect(reachableStep("app", { ...empty, words: "   " })).toBe("describe");
    expect(reachableStep("app", described)).toBe("app");
    expect(reachableStep("name", described)).toBe("connect");
    // A stale shared-app draft cannot skip the required connection.
    expect(reachableStep("connect", described)).toBe("connect");
    // Your own app: naming waits for a connected app.
    expect(reachableStep("connect", { ...described, app: "own" })).toBe("connect");
    expect(reachableStep("name", { ...described, app: "own" })).toBe("connect");
    expect(reachableStep("name", { ...described, app: "own" }, true)).toBe("name");
  });

  it("start on step 1 until Continue leaves it, however filled in the box is (a start screen's prefill, kept words)", () => {
    const prefilled = { words: "Give moderators /warn and /ban commands.", app: "camel", described: false } as const;
    expect(reachableStep("app", prefilled)).toBe("describe");
    expect(reachableStep("name", prefilled)).toBe("describe");
    expect(reachableStep("name", { ...prefilled, described: true })).toBe("connect");
    expect(reachableStep("name", { ...prefilled, described: true }, true)).toBe("name");
  });

  it("keep step 1's words in the tab for a reload, for the screen they were written on, until the bot is made", () => {
    const items = new Map<string, string>();
    const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) };
    expect(keptWords(storage, "moderation")).toBeNull();
    keepWords(storage, "moderation", "Ban spammers, and log it.");
    expect(keptWords(storage, "moderation")).toBe("Ban spammers, and log it.");
    expect(keptWords(storage, null)).toBeNull();
    expect(keptWords(storage, "voice")).toBeNull();
    keepWords(storage, null, "Roll dice");
    expect(keptWords(storage, null)).toBe("Roll dice");
    forgetWords(storage);
    expect(keptWords(storage, null)).toBeNull();
    // Unreadable, blank, or no storage at all: nothing.
    items.set("camel-bots:new:words", "{");
    expect(keptWords(storage, null)).toBeNull();
    keepWords(storage, null, "   ");
    expect(keptWords(storage, null)).toBeNull();
    const broken = { getItem: () => { throw new Error("off"); }, setItem: () => { throw new Error("off"); }, removeItem: () => { throw new Error("off"); } };
    expect(() => keepWords(broken, null, "x")).not.toThrow();
    expect(keptWords(broken, null)).toBeNull();
    expect(() => forgetWords(broken)).not.toThrow();
    expect(keptWords(null, null)).toBeNull();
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
    // A known bot's name, or Discord's or camel's own (the server's list): why, in plain words, as the server says it.
    expect(nameProblem("mee6", mine)).toBe("mee6 is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one.");
    for (const name of ["carl-bot", "carlbot", "dyno-bot", "poketwo", "dank-memer", "ticket_tool"]) expect(nameProblem(name, mine), name).toMatch(/is already a well-known Discord bot/);
    expect(nameProblem("clyde", mine)).toBe("clyde is a name Discord uses for itself. Pick another.");
    expect(nameProblem("camel-bot", mine)).toBe("camel-bot is a name Camel uses for itself. Pick another.");
    for (const name of ["dynamo", "mudae-fan", "craigslist-helper", "carl"]) expect(nameProblem(name, mine), name).toBeNull();
  });

  it("offer a fix that works", () => {
    expect(nameFix("Brainy Bot!", mine)).toBe("brainy-bot");
    expect(nameFix("Mochi", mine)).toBe("mochi-2");
    expect(nameFix("quizzy", mine)).toBe("quizzy-2");
    expect(nameFix("help", mine)).toBe("help-bot");
    // A known name gets no copy of it (a number after it is still that name): only the name camel suggested, while it's
    // fine; otherwise nothing.
    for (const name of ["mee6", "carl-bot", "camel", "camel-bot", "discord", "clyde"]) {
      expect(nameFix(name, mine), name).toBeNull();
      expect(nameFix(name, mine, "clatter"), name).toBe("clatter");
    }
    expect(nameFix("mee6", mine, "quizzy")).toBeNull();
    expect(nameFix("mee6", mine, "dyno")).toBeNull();
    expect(nameFix("!!!", mine)).toBeNull();
    expect(nameFix("brainy", mine)).toBeNull();
    for (const name of ["Brainy Bot!", "Mochi", "quizzy", "help", "x".repeat(40)]) expect(nameProblem(nameFix(name, mine)!, mine)).toBeNull();
    expect(isKnownName("mee6")).toBe(true);
    expect(isKnownName("mee6-1")).toBe(false);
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
    // Not a word that only follows "named" or "called": the next name asked for, else the kind's.
    expect(suggestName("Start a thread on each post, named after the show and episode", [])).toBe("pip");
    expect(suggestName("Roll dice in a channel called the tavern", [])).toBe("mochi");
    expect(suggestName("A trivia bot called something like quiz night", [])).toBe("quizzy");
    for (const filler of ["after", "for", "by", "like", "something", "the", "a", "an", "it", "whatever", "my", "our", "his", "her", "out", "up", "when", "every", "each"]) {
      expect(suggestName(`A bot named ${filler} our club`, []), filler).toBe("pip");
      expect(suggestName(`A bot called ${filler.toUpperCase()} our club`, []), filler).toBe("pip");
    }
    expect(suggestName("A thread named after the episode, in a bot called Ziggy", [])).toBe("ziggy");
    expect(suggestName("A bot named my favorite fox", [])).toBe("pip");
    expect(suggestName("A bot named Myra", [])).toBe("myra");
    // A name that only starts like one of them, or a quoted one, is still a name.
    expect(suggestName("A bot named Theo", [])).toBe("theo");
    expect(suggestName("A bot called Afterglow", [])).toBe("afterglow");
    expect(suggestName("A bot called a-team", [])).toBe("a-team");
    expect(suggestName('A bot named "The Oracle"', [])).toBe("the-oracle");
    // The kind given (a start screen's), in place of the guess.
    expect(suggestName("Take applications in a form with four questions", [])).toBe("quizzy");
    expect(suggestName("Take applications in a form with four questions", [], "hello")).toBe("pip");
    expect(suggestName("A bot called Ziggy, with questions", [], "hello")).toBe("ziggy");
    expect(suggestPicture("Take applications in a form with four questions", []).emoji).toBe("🧠");
    expect(suggestPicture("Take applications in a form with four questions", [], "hello").emoji).toBe("🤖");
    // A name Camel keeps gets -bot, as the server makes names; a known one (a popular bot's, Discord's or camel's own)
    // the kind's names instead. Never one the server refuses: an idea's link makes its bot with it.
    expect(suggestName("A bot named help", [])).toBe("help-bot");
    expect(suggestName("A bot named help", ["help-bot"])).toBe("help-bot-2");
    expect(suggestName("Roll dice, a bot called MEE6 for my server", [])).toBe("mochi");
    expect(suggestName("Roll dice, a bot named camel", [])).toBe("mochi");
    expect(suggestName("Roll dice, a bot named Clyde", [])).toBe("mochi");
    for (const words of ["Roll dice", "Trivia night", "hi", "named HELP", "named camel", "called Dyno", "called discord"]) expect(nameProblem(suggestName(words, mine), mine), words).toBeNull();
    // None of the names it suggests is a known one, whatever it was asked for.
    for (const words of ["Roll dice", "trivia", "welcome", "a fun fact", "hello"]) {
      for (const name of KINDS[kindOf(words)].names) expect(nameProblem(name, []), name).toBeNull();
    }
    for (const known of KNOWN_NAMES) {
      for (const words of [`A bot called ${known.name}`, `A bot named “${known.name}” for our server`]) expect(nameProblem(suggestName(words, mine), mine), words).toBeNull();
    }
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

  it("takes no new name that's a known bot's or Discord's own; the one the app has stays", () => {
    expect(appNameProblem("Dank Memer", "Pebble")).toBe("Dank Memer is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one.");
    expect(appNameProblem("Discord Staff")).toBe("Discord Staff is a name Discord uses for itself. Pick another.");
    expect(appNameProblem(" MEE6 ", "MEE6")).toBeNull();
    expect(appNameProblem("automod", "Automod")).toBeNull();
    expect(appNameProblem("Dynamo")).toBeNull();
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
