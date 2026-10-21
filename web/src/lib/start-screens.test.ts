import { START_ADD_ONS, START_SCREEN_SLUG } from "@shared/create-flow-steps";
import { describe, expect, it } from "vitest";
import { MAX_ASK } from "./kickoff";
import { signInUrl } from "./sign-in";
import {
  addSentence, allAddOns, DEFAULT_START_SCREEN, removeSentence, START_SCREEN_LIMITS, START_SCREENS, startScreen, startState, startWords, toggleAddOn, type AddOn,
} from "./start-screens";

const purge: AddOn = { id: "purge", label: "Bulk-delete messages", sentence: "Give moderators a /purge command that deletes as many recent messages as they choose, up to 100." };
const embeds: AddOn = { id: "embeds", label: "Log mod actions", sentence: "Post each warning, timeout, kick and ban in a #mod-log channel as a red embed with the member's picture." };

describe("which start screen /new?for= opens", () => {
  it("is the default one, exactly as before, for a missing or unknown slug", () => {
    for (const slug of [undefined, null, "", "  ", "nope", "constructor", "__proto__", "toString", "<b>voice</b>", "voice-bot"]) {
      const screen = startScreen(slug);
      expect(screen, String(slug)).toEqual({
        slug: null,
        title: "What should your bot do?",
        subtitle: "Describe it in your own words. You can change anything later.",
        prefill: "",
        placeholder: "Roll dice for our D&D group, with a button to roll again",
        ideasLabel: "Or start from an idea:",
        ideas: DEFAULT_START_SCREEN.ideas,
        addOnsLabel: "Add a line:",
        addOnGroups: [],
      });
    }
    expect(DEFAULT_START_SCREEN.ideas.map((idea) => `${idea.emoji} ${idea.label}`)).toEqual([
      "🎙️ Voice chat bot", "🎲 Dice roller", "🧠 Trivia night", "👋 Welcome people", "💡 Fun facts", "💬 AI chat buddy", "🎫 Support tickets", "🛡️ Moderation", "✅ Verify and roles",
    ]);
  });

  it("is the slug's entry, with the default's for what it leaves out", () => {
    const voice = startScreen("voice");
    expect(voice.slug).toBe("voice");
    expect(voice.title).toBe("What should your voice bot do?");
    expect(voice.ideasLabel).toBe(DEFAULT_START_SCREEN.ideasLabel);
    expect(voice.addOnsLabel).toBe(DEFAULT_START_SCREEN.addOnsLabel);
    expect(voice.prefill).toBe("");
    expect(voice.addOnGroups).toEqual([{ label: null, addOns: START_SCREENS.voice.addOns }]);
    // As typed in a link, any case.
    expect(startScreen(" Voice ").slug).toBe("voice");

    const roblox = startScreen("roblox");
    expect(roblox.ideasLabel).toBe(DEFAULT_START_SCREEN.ideasLabel);
    expect(roblox.prefill).toBe("");
    expect(roblox.ideas.map((idea) => idea.label)).toEqual(["SSU votes", "Shift logs", "Applications", "Infraction logs", "Server updates", "Tournaments"]);
    expect(roblox.addOnGroups).toEqual([]);

    // No ideas, a prefill, and add-ons in labelled groups.
    const moderation = startScreen("moderation");
    expect(moderation.ideas).toEqual([]);
    expect(moderation.prefill).toMatch(/^Give moderators \/warn/);
    expect(moderation.addOnGroups.map((group) => group.label)).toEqual(["Rules", "Logs and commands"]);
    expect(allAddOns(moderation).map((addOn) => addOn.id)).toEqual(["warnings", "blocked-words", "mass-deletes", "embeds", "edit-log", "purge"]);
  });

  it("takes a row of add-ons first, then the groups, and leaves out empty groups", () => {
    START_SCREENS["test-mixed"] = { addOns: [purge], addOnGroups: [{ label: "Style", addOns: [embeds] }, { label: "Empty", addOns: [] }] };
    try {
      expect(startScreen("test-mixed").addOnGroups).toEqual([{ label: null, addOns: [purge] }, { label: "Style", addOns: [embeds] }]);
    } finally {
      delete START_SCREENS["test-mixed"];
    }
  });
});

describe("what the box starts with", () => {
  it("is a prompt it was given, else the screen's prefill", () => {
    const moderation = startScreen("moderation");
    expect(startWords(moderation)).toBe(moderation.prefill);
    expect(startWords(moderation, "A bot that bans spammers")).toBe("A bot that bans spammers");
    expect(startWords(moderation, "   ")).toBe(moderation.prefill);
    expect(startWords(moderation, null)).toBe(moderation.prefill);
    expect(startWords(startScreen(null))).toBe("");
    expect(startWords(startScreen(null), "Roll dice")).toBe("Roll dice");
  });

  it("has the add-ons a link asks for by id on, once each, in its order; other ids do nothing", () => {
    const moderation = startScreen("moderation");
    expect(startState(moderation, { add: "embeds,purge" })).toEqual({ words: `${moderation.prefill}\n${embeds.sentence}\n${purge.sentence}`, added: ["embeds", "purge"] });
    expect(startState(moderation, { add: "purge, EMBEDS,purge,nope,,<b>hi</b>" })).toEqual({ words: `${moderation.prefill}\n${purge.sentence}\n${embeds.sentence}`, added: ["purge", "embeds"] });
    expect(startState(moderation)).toEqual({ words: moderation.prefill, added: [] });
    expect(startState(moderation, { add: "" })).toEqual({ words: moderation.prefill, added: [] });
    // Another screen's ids, or the default screen's (it has none).
    expect(startState(startScreen("voice"), { add: "embeds" })).toEqual({ words: "", added: [] });
    expect(startState(startScreen(null), { add: "embeds" })).toEqual({ words: "", added: [] });
    // With a prompt, after it.
    expect(startState(moderation, { prompt: "Ban spammers", add: "purge" }).words).toBe(`Ban spammers\n${purge.sentence}`);
  });
});

describe("add-ons", () => {
  it("add their sentence on a line of its own at the end", () => {
    expect(addSentence("", "B.")).toBe("B.");
    expect(addSentence("  \n", "B.")).toBe("B.");
    expect(addSentence("A.", "B.")).toBe("A.\nB.");
    expect(addSentence("A.  ", "B.")).toBe("A.\nB.");
    expect(addSentence("A.\n", "B.")).toBe("A.\nB.");
    expect(addSentence("A.\n\n", "B.")).toBe("A.\n\nB.");
    // Never longer than the box takes.
    expect(addSentence("x".repeat(MAX_ASK - 2), "B.")).toBeNull();
    expect(addSentence("x".repeat(MAX_ASK - 3), "B.")).toBe(`${"x".repeat(MAX_ASK - 3)}\nB.`);
  });

  it("take their sentence out again only while it's unchanged on its own line", () => {
    expect(removeSentence("A.\nB.", "B.")).toBe("A.");
    expect(removeSentence("B.\nA.", "B.")).toBe("A.");
    expect(removeSentence("B.", "B.")).toBe("");
    expect(removeSentence("A.\nB.  \nC.", "B.")).toBe("A.\nC.");
    // The last copy, when there are two.
    expect(removeSentence("B.\nA.\nB.", "B.")).toBe("B.\nA.");
    // Changed, joined to other words, or gone: left alone.
    expect(removeSentence("A.\nB, but nicer.", "B.")).toBeNull();
    expect(removeSentence("A. B.", "B.")).toBeNull();
    expect(removeSentence("A.", "B.")).toBeNull();
  });

  it("toggle: a click adds and marks, another takes out and unmarks; an edited sentence stays, only unmarked", () => {
    const start = { words: "Moderate my server.", added: [] };
    const one = toggleAddOn(start, purge);
    expect(one).toEqual({ words: `Moderate my server.\n${purge.sentence}`, added: ["purge"] });
    const two = toggleAddOn(one, embeds);
    expect(two).toEqual({ words: `Moderate my server.\n${purge.sentence}\n${embeds.sentence}`, added: ["purge", "embeds"] });
    expect(toggleAddOn(two, purge)).toEqual({ words: `Moderate my server.\n${embeds.sentence}`, added: ["embeds"] });
    expect(toggleAddOn(toggleAddOn(two, purge), embeds)).toEqual(start);
    // Edited after it was added: the text is theirs now.
    const edited = { ...two, words: two.words.replace("up to 100", "up to 50") };
    expect(toggleAddOn(edited, purge)).toEqual({ words: edited.words, added: ["embeds"] });
    // Too long to add: nothing changes, and it isn't marked.
    const full = { words: "x".repeat(MAX_ASK - 10), added: [] };
    expect(toggleAddOn(full, purge)).toEqual(full);
  });
});

describe("signing in keeps the start screen", () => {
  it("comes back to /new with for and add, the source going with the sign-in", () => {
    const url = new URL(signInUrl({ pathname: "/new", search: "?for=moderation&add=embeds,purge&ref=seo-moderation" }), "https://bots.example");
    expect(url.searchParams.get("ref")).toBe("seo-moderation");
    const back = new URL(url.searchParams.get("next")!, "https://bots.example");
    expect(back.pathname).toBe("/new");
    expect(back.searchParams.get("ref")).toBeNull();
    expect(startScreen(back.searchParams.get("for")).slug).toBe("moderation");
    expect(startState(startScreen(back.searchParams.get("for")), { add: back.searchParams.get("add") }).added).toEqual(["embeds", "purge"]);
  });
});

describe("every start screen", () => {
  const screens = Object.entries({ default: DEFAULT_START_SCREEN, ...START_SCREENS });
  const L = START_SCREEN_LIMITS;
  /** A ping bots can't send (their messages never ping roles, @everyone or @here), or promising one. */
  const PING = /@everyone|@here|<@|\bping(s|ed|ing)?\b/i;

  it("has a slug a link can carry, kept by the server's /new through sign-in", () => {
    for (const slug of Object.keys(START_SCREENS)) {
      expect(slug).toMatch(START_SCREEN_SLUG);
      expect(slug.length).toBeLessThanOrEqual(L.slug);
      expect(startScreen(slug).slug).toBe(slug);
    }
  });

  it("is within the limits, with labels and ids unique on it", () => {
    for (const [slug] of screens) {
      const screen = startScreen(slug === "default" ? null : slug);
      const at = (what: string) => `${slug}: ${what}`;
      expect(screen.title.length, at("title")).toBeLessThanOrEqual(L.title);
      expect(screen.subtitle.length, at("subtitle")).toBeLessThanOrEqual(L.subtitle);
      expect(screen.placeholder.length, at("placeholder")).toBeLessThanOrEqual(L.placeholder);
      expect(screen.prefill.length, at("prefill")).toBeLessThanOrEqual(L.prefill);
      for (const label of [screen.ideasLabel, screen.addOnsLabel, ...screen.addOnGroups.map((group) => group.label ?? "")]) expect(label.length, at(label)).toBeLessThanOrEqual(L.label);
      for (const text of [screen.title, screen.subtitle, screen.placeholder, screen.ideasLabel, screen.addOnsLabel]) expect(text.trim(), at("text")).not.toBe("");
      expect(new Set(screen.ideas.map((idea) => idea.label)).size, at("idea labels")).toBe(screen.ideas.length);
      for (const idea of screen.ideas) {
        expect(idea.label.length, at(idea.label)).toBeLessThanOrEqual(L.label);
        expect(idea.prompt.length, at(idea.label)).toBeLessThanOrEqual(L.prompt);
        expect(idea.emoji, at(idea.label)).not.toBe("");
      }
      const addOns = allAddOns(screen);
      expect(new Set(addOns.map((addOn) => addOn.id)).size, at("add-on ids")).toBe(addOns.length);
      expect(new Set(addOns.map((addOn) => addOn.label)).size, at("add-on labels")).toBe(addOns.length);
      expect(addOns.length, at("all add-ons, in a link")).toBeLessThanOrEqual(20);
      for (const addOn of addOns) {
        expect(addOn.id, at(addOn.label)).toMatch(START_SCREEN_SLUG);
        expect(addOn.id.length, at(addOn.label)).toBeLessThanOrEqual(L.id);
        expect(addOn.label.length, at(addOn.label)).toBeLessThanOrEqual(L.label);
        expect(addOn.sentence.length, at(addOn.label)).toBeLessThanOrEqual(L.sentence);
        // A sentence of its own, on a line of its own.
        expect(addOn.sentence, at(addOn.label)).toMatch(/^[A-Z/].*\.$/);
        expect(addOn.sentence, at(addOn.label)).not.toMatch(/\n/);
      }
      if (addOns.length) expect(addOns.map((addOn) => addOn.id).join(","), at("every add-on, in a link")).toMatch(START_ADD_ONS);
      // Every add-on on at once still fits in the box.
      expect(startState(screen, { add: addOns.map((addOn) => addOn.id).join(",") }).added, at("all on")).toEqual(addOns.map((addOn) => addOn.id));
    }
  });

  it("promises no pings of roles, @everyone or @here", () => {
    for (const [slug] of screens) {
      const screen = startScreen(slug === "default" ? null : slug);
      const texts = [screen.title, screen.subtitle, screen.prefill, screen.placeholder, ...screen.ideas.flatMap((idea) => [idea.label, idea.prompt]), ...allAddOns(screen).flatMap((addOn) => [addOn.label, addOn.sentence])];
      for (const text of texts) expect(text, `${slug}: ${text}`).not.toMatch(PING);
    }
  });

  it("says what the bot does, upbeat: no limits spelled out (a reassurance goes in REASSURING)", () => {
    const REASSURING: string[] = [];
    for (const [slug] of screens) {
      const screen = startScreen(slug === "default" ? null : slug);
      const texts = [screen.title, screen.subtitle, screen.prefill, screen.placeholder, screen.ideasLabel, screen.addOnsLabel, ...screen.ideas.flatMap((idea) => [idea.label, idea.prompt]), ...allAddOns(screen).flatMap((addOn) => [addOn.label, addOn.sentence])];
      for (const text of texts.filter((text) => !REASSURING.includes(text))) {
        expect(text, `${slug}: ${text}`).not.toMatch(/\b(not|never|no|cannot|can't|won't|doesn't|don't|isn't|aren't)\b/i);
      }
    }
  });

  it("promises nothing a bot can't do in a voice call, and needs no API key", () => {
    for (const [slug] of screens) {
      const screen = startScreen(slug === "default" ? null : slug);
      const texts = [screen.prefill, ...screen.ideas.map((idea) => idea.prompt), ...allAddOns(screen).map((addOn) => addOn.sentence)];
      for (const text of texts) {
        expect(text, `${slug}: ${text}`).not.toMatch(/\b(mute|move|disconnect|kick)s?\b[^.]*\b(call|voice)\b|\b(play|plays|playing)\b[^.]*\b(music|songs?)\b/i);
        expect(text, `${slug}: ${text}`).not.toMatch(/\b(api key|server key|open cloud|er:lc)\b/i);
      }
    }
  });
});
