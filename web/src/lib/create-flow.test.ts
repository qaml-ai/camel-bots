import { KNOWN_NAMES } from "@known-names";
import { describe, expect, it } from "vitest";
import { appNameProblem, flowSteps, freePictures, isKnownName, KINDS, kindOf, nameFix, nameProblem, PICTURE_COLORS, PICTURES, reachableStep, readsMessages, suggestName, suggestPicture } from "./create-flow";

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
    // A known bot's name, or Discord's or camel's own (the server's list): why, in plain words, as the server says it.
    expect(nameProblem("mee6", mine)).toBe("mee6 is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one.");
    for (const name of ["carl-bot", "carlbot", "dyno-bot", "poketwo", "dank-memer", "ticket_tool"]) expect(nameProblem(name, mine), name).toMatch(/is already a well-known Discord bot/);
    expect(nameProblem("clyde", mine)).toBe("clyde is a name Discord uses for itself. Pick another.");
    expect(nameProblem("camel-bot", mine)).toBe("camel-bot is a name camel uses for itself. Pick another.");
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
  it("leave out the ones your bots use, and suggest the kind's own when it's free", () => {
    expect(freePictures([])).toEqual(PICTURES);
    expect(freePictures(["🎲", "🧠"])).toEqual(PICTURES.slice(2));
    expect(suggestPicture("Roll dice", [])).toBe("🎲");
    expect(suggestPicture("Roll dice", ["🎲", "🧠", "👋"])).toBe("💡");
    expect(suggestPicture("Something else", [])).toBe("🤖");
    expect(suggestPicture("Roll dice", PICTURES)).toBe("🎲");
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
