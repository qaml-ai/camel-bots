import { MAX_START_ADD_LENGTH, MAX_START_ADD_ONS, START_SCREEN_SLUG, startAddOnIds, startPath } from "@shared/create-flow-steps";
import { describe, expect, it } from "vitest";
import { KINDS, kindOf, suggestName } from "./create-flow";
import { MAX_ASK } from "./kickoff";
import { signInUrl } from "./sign-in";
import {
  addedIds, addSentence, allAddOns, DEFAULT_START_SCREEN, hasSentence, removeSentence, screenKind, START_SCREEN_LIMITS, START_SCREENS, startScreen, startWords, toggleAddOn, type AddOn,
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
        kind: null,
      });
    }
    // In the order people ask for them (ops: scripts/ops.ts prompts, 1,662 openings), not the order they were built in.
    expect(DEFAULT_START_SCREEN.ideas.map((idea) => `${idea.emoji} ${idea.label}`)).toEqual([
      "💬 AI chat buddy", "👋 Welcome people", "🎫 Support tickets", "✅ Verify and roles", "🛡️ Moderation", "🎙️ Voice chat bot", "🎲 Dice roller", "🧠 Trivia night", "💡 Fun facts",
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

    // Filled in, one row of add-ons whose ids are camelai.com/discord/birthday-bot's idea cards' ids.
    const birthday = startScreen("birthday");
    expect(birthday.title).toBe("What should your birthday bot do?");
    expect(birthday.ideas).toEqual([]);
    expect(birthday.prefill).toMatch(/^Let members save their birthday .* with \/birthday set\./);
    expect(allAddOns(birthday).map((addOn) => addOn.id)).toEqual(["role", "card", "dm", "month", "countdown"]);
    expect(startWords(birthday, "role")).toBe(`${birthday.prefill}\n${START_SCREENS.birthday.addOns![0].sentence}`);

    // Filled in, two groups whose ids camelai.com/discord/giveaway-bot's rule tickets use.
    const giveaway = startScreen("giveaway");
    expect(giveaway.title).toBe("What should your giveaway bot do?");
    expect(giveaway.ideas).toEqual([]);
    expect(giveaway.prefill).toMatch(/^Give organizers a \/giveaway command/);
    expect(giveaway.addOnGroups.map((group) => group.label)).toEqual(["Who can enter", "After the draw"]);
    expect(allAddOns(giveaway).map((addOn) => addOn.id)).toEqual(["role", "age", "boost", "once", "claim", "reroll", "dm"]);

    // Filled in with camelai.com/discord/reaction-roles' six colors, two groups of add-ons.
    const roles = startScreen("reaction-roles");
    expect(roles.title).toBe("What should your role bot do?");
    expect(roles.ideas).toEqual([]);
    expect(roles.prefill).toMatch(/^Give staff a \/roles command .* Ruby, Amber, Lemon, Mint, Ocean and Grape\./);
    expect(roles.addOnGroups.map((group) => group.label)).toEqual(["More ways to pick", "New members"]);
    expect(allAddOns(roles).map((addOn) => addOn.id)).toEqual(["reactions", "menu", "channels", "auto-role", "swap"]);

    // Filled in, with camelai.com/discord/ticket-bot's six kinds of ticket as ideas.
    const ticket = startScreen("ticket");
    expect(ticket.title).toBe("What should your ticket bot do?");
    expect(ticket.prefill).toMatch(/^Let members open a support ticket with a button\. /);
    expect(ticket.ideasLabel).toBe("Or pick a kind of ticket:");
    expect(ticket.ideas.map((idea) => idea.label)).toEqual(["Question", "Report a member", "Appeal a warning", "Partnership", "Order help", "Bug report"]);
    expect(ticket.addOnGroups).toEqual([]);

    // Filled in, three groups whose ids camelai.com/discord/logging-bot's tapes use.
    const logging = startScreen("logging");
    expect(logging.title).toBe("What should your logging bot do?");
    expect(logging.ideas).toEqual([]);
    expect(logging.prefill).toMatch(/^Keep a copy of each message\. /);
    expect(logging.addOnGroups.map((group) => group.label)).toEqual(["Members", "Server", "Read it back"]);
    expect(allAddOns(logging).map((addOn) => addOn.id)).toEqual(["members", "invites", "nicknames", "roles", "server", "staff", "voice", "history", "recap", "export"]);

    // Filled in, one row of add-ons whose ids are camelai.com/discord/trivia-bot's rounds and its own-list tile.
    const trivia = startScreen("trivia");
    expect(trivia.title).toBe("What should your trivia bot do?");
    expect(trivia.ideas).toEqual([]);
    expect(trivia.prefill).toMatch(/^Make a trivia bot\. \/trivia asks/);
    expect(allAddOns(trivia).map((addOn) => addOn.id)).toEqual(["typed", "picture", "daily", "champion", "own-list"]);

    // Filled in with camelai.com/discord/leveling-bot's default rules, one row of add-ons whose ids are its badges'.
    const leveling = startScreen("leveling");
    expect(leveling.title).toBe("What should your leveling bot do?");
    expect(leveling.ideas).toEqual([]);
    expect(leveling.prefill).toMatch(/^Build a leveling bot for my server\. Each message earns 15 to 25 XP/);
    expect(allAddOns(leveling).map((addOn) => addOn.id)).toEqual(["voice", "boost", "weekends", "dm", "art", "staff"]);

    // Filled in with camelai.com/discord/application-bot's work order, and its six position forms as ideas.
    const application = startScreen("application");
    expect(application.title).toBe("What should your application bot do?");
    expect(application.prefill).toMatch(/^Make a staff application bot\. \/apply opens a form with four questions\./);
    expect(application.ideasLabel).toBe("Or start from a form:");
    expect(application.ideas.map((idea) => idea.label)).toEqual(["Moderator", "Event host", "Artist", "Partnership", "Minecraft whitelist", "Roleplay department"]);
    expect(application.addOnGroups).toEqual([]);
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
  it("is the screen's prefill, then the add-ons a link asks for by id, once each, in its order; other ids do nothing", () => {
    const moderation = startScreen("moderation");
    expect(startWords(moderation)).toBe(moderation.prefill);
    expect(startWords(moderation, "")).toBe(moderation.prefill);
    expect(startWords(startScreen(null))).toBe("");
    expect(startWords(moderation, "embeds,purge")).toBe(`${moderation.prefill}\n${embeds.sentence}\n${purge.sentence}`);
    expect(startWords(moderation, "purge, EMBEDS,purge,nope,,<b>hi</b>")).toBe(`${moderation.prefill}\n${purge.sentence}\n${embeds.sentence}`);
    expect(addedIds(moderation, startWords(moderation, "purge,embeds"))).toEqual(["embeds", "purge"]);
    // Another screen's ids, or the default screen's (it has none).
    expect(startWords(startScreen("voice"), "embeds")).toBe("");
    expect(startWords(startScreen(null), "embeds")).toBe("");
  });
});

describe("a link's for and add, read the same by the server's /new and the web app", () => {
  it("for: trimmed and lowercased, else nothing", () => {
    expect(startScreen(" Voice ").slug).toBe("voice");
    expect(startPath(new URLSearchParams("for=%20Voice%20&ref=seo"))).toBe("/new?for=voice");
    expect(startPath(new URLSearchParams("for=a%20b"))).toBe("/new");
  });

  it("add: each id on its own, trimmed and lowercased, once each, 20 at most; a too-long add is ignored whole", () => {
    expect(startAddOnIds("embeds,purge,")).toEqual(["embeds", "purge"]);
    expect(startAddOnIds("embeds, PURGE ,,embeds,<b>,a b")).toEqual(["embeds", "purge"]);
    expect(startAddOnIds(Array.from({ length: 25 }, (_, i) => `a${i}`).join(","))).toHaveLength(MAX_START_ADD_ONS);
    expect(startAddOnIds(`embeds,${"x".repeat(MAX_START_ADD_LENGTH)}`)).toEqual([]);
    expect(startAddOnIds(null)).toEqual([]);
    // What the server keeps through sign-in is what the web app then reads.
    const path = startPath(new URLSearchParams("for=moderation&add=embeds,%20purge,&ref=seo"));
    expect(path).toBe("/new?for=moderation&add=embeds,purge");
    const back = new URL(path, "https://bots.example").searchParams;
    expect(startWords(startScreen(back.get("for")), back.get("add"))).toBe(startWords(startScreen("moderation"), "embeds, purge,"));
  });

  it("repeated: the last one, as the web app's router reads it", () => {
    expect(startPath(new URLSearchParams("for=voice&for=moderation&add=web&add=embeds"))).toBe("/new?for=moderation&add=embeds");
    const search = Object.fromEntries(new URLSearchParams("for=voice&for=moderation"));
    expect(search.for).toBe("moderation");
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

  it("are on while their sentence is a line of its own, as written", () => {
    expect(hasSentence("A.\nB.", "B.")).toBe(true);
    expect(hasSentence("A.\n  B.  ", "B.")).toBe(true);
    expect(hasSentence("A. B.", "B.")).toBe(false);
    expect(hasSentence("A.\nB, but nicer.", "B.")).toBe(false);
    expect(removeSentence("A.\nB.", "B.")).toBe("A.");
    expect(removeSentence("B.\nA.", "B.")).toBe("A.");
    expect(removeSentence("B.", "B.")).toBe("");
    expect(removeSentence("A.\nB.  \nC.", "B.")).toBe("A.\nC.");
    // The last copy, when there are two.
    expect(removeSentence("B.\nA.\nB.", "B.")).toBe("B.\nA.");
    expect(removeSentence("A.\nB, but nicer.", "B.")).toBeNull();
  });

  it("toggle as their chip shows: on, the line comes out; off (never added, edited or deleted), it goes in", () => {
    const moderation = startScreen("moderation");
    const start = "Moderate my server.";
    const one = toggleAddOn(start, purge);
    expect(one).toBe(`Moderate my server.\n${purge.sentence}`);
    const two = toggleAddOn(one, embeds);
    expect(two).toBe(`Moderate my server.\n${purge.sentence}\n${embeds.sentence}`);
    expect(addedIds(moderation, two)).toEqual(["embeds", "purge"]);
    expect(toggleAddOn(two, purge)).toBe(`Moderate my server.\n${embeds.sentence}`);
    expect(toggleAddOn(toggleAddOn(two, purge), embeds)).toBe(start);
    // Edited after it was added: its chip is off, the words stay theirs, and a click adds the sentence again.
    const edited = two.replace("up to 100", "up to 50");
    expect(addedIds(moderation, edited)).toEqual(["embeds"]);
    expect(toggleAddOn(edited, purge)).toBe(`${edited}\n${purge.sentence}`);
    // The box cleared: every chip is off, and one click brings its sentence back.
    expect(addedIds(moderation, "")).toEqual([]);
    expect(toggleAddOn("", embeds)).toBe(embeds.sentence);
    // Too long to add: nothing changes.
    const full = "x".repeat(MAX_ASK - 10);
    expect(toggleAddOn(full, purge)).toBe(full);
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
    const screen = startScreen(back.searchParams.get("for"));
    expect(addedIds(screen, startWords(screen, back.searchParams.get("add")))).toEqual(["embeds", "purge"]);
  });
});

/**
 * camelai.com/discord's pages, by their path, with the `for` their builder links send (CAMEL_BOTS_SKINS and each
 * page's SKIN, in camelai-salessite's app/lib/camel-bots.ts and app/components/discord-<page>/) and the add-on ids
 * their links carry in `add`. A `for` without an entry would open the default screen, and an id the screen lacks would
 * do nothing, so a new page, or a page sending a new id, goes here too. (A link that also carries a `prompt` makes its
 * bot from the prompt, without a start screen: the server's GET /new. The ids are still checked for when it doesn't.)
 */
const LANDING_PAGES: Record<string, { for: string; add?: string[] }> = {
  "voice-bot": { for: "voice" },
  "moderation-bot": { for: "moderation", add: ["warnings", "blocked-words", "mass-deletes", "embeds", "edit-log", "purge"] },
  "roblox-bot": { for: "roblox" },
  "ticket-bot": { for: "ticket" },
  "welcome-bot": { for: "welcome" },
  "verification-bot": { for: "verification" },
  "birthday-bot": { for: "birthday" },
  "translator-bot": { for: "translator" },
  "ai-chatbot": { for: "ai-chat" },
  "economy-bot": { for: "economy" },
  "giveaway-bot": { for: "giveaway" },
  "leveling-bot": { for: "leveling" },
  "reaction-roles": { for: "reaction-roles" },
  "logging-bot": { for: "logging" },
  "reminder-bot": { for: "reminder" },
  "event-bot": { for: "event" },
  "minecraft-bot": { for: "minecraft" },
  "dnd-dice-bot": { for: "dnd" },
  "trivia-bot": { for: "trivia" },
  "application-bot": { for: "application" },
  "starboard-bot": { for: "starboard", add: ["custom-emoji", "per-channel", "no-self-stars", "weekly-best", "top-command", "take-down"] },
  "counting-bot": { for: "counting", add: ["no-doubles", "math", "saves", "edits", "milestones", "ruiner-role"] },
  "confession-bot": { for: "confession", add: ["staff-review", "ai-check", "anon-replies"] },
  "embed-bot": { for: "embed" },
  "rpg-bot": { for: "rpg" },
  "anime-bot": { for: "anime", add: ["lookup", "season", "guess", "party", "threads", "ratings"] },
  "fortnite-bot": { for: "fortnite", add: ["check-in", "lfg", "shop", "wishlist"] },
  "poll-bot": { for: "poll" },
  "fantasy-football-bot": { for: "fantasy-football" },
  "halloween-bot": { for: "halloween", add: ["ghost-drops", "spookify", "haunted-pictures", "candy-shop", "countdown", "every-october"] },
  "streamer-bot": { for: "streamer" },
  "study-bot": { for: "study" },
};

describe("camelai.com's pages", () => {
  it("each open their own start screen, with ideas or a description to start from", () => {
    for (const [page, { for: key }] of Object.entries(LANDING_PAGES)) {
      const screen = startScreen(key);
      expect(screen.slug, page).toBe(key);
      expect(screen.title, page).not.toBe(DEFAULT_START_SCREEN.title);
      expect(screen.ideas.length > 0 || screen.prefill !== "", `${page}: ideas or a prefill`).toBe(true);
    }
  });

  it("start with every add-on their links send switched on", () => {
    for (const [page, { for: key, add = [] }] of Object.entries(LANDING_PAGES)) {
      const screen = startScreen(key);
      const ids = allAddOns(screen).map((addOn) => addOn.id);
      for (const id of add) expect(ids, `${page}: add=${id}`).toContain(id);
      expect(addedIds(screen, startWords(screen, add.join(","))), page).toEqual(ids.filter((id) => add.includes(id)));
    }
  });

  it("have a start screen each, and every start screen has its page", () => {
    expect(Object.values(LANDING_PAGES).map((page) => page.for).sort()).toEqual(Object.keys(START_SCREENS).sort());
  });
});

describe("a screen's own kind of bot", () => {
  it("is the one shown and suggested for while the words are the screen's: its prefill, an idea, or its add-ons", () => {
    const application = startScreen("application");
    expect(application.kind).toBe("hello");
    // "A form with four questions" isn't a trivia bot.
    expect(kindOf(application.prefill)).toBe("trivia");
    expect(screenKind(application, application.prefill)).toBe("hello");
    expect(screenKind(application, `${application.prefill}\nAlso give the Helper role.`)).toBe("hello");
    expect(screenKind(application, "")).toBe("hello");
    // Changed past its first sentence, as its line invites ("Change the questions and roles"): still its own.
    const five = application.prefill.replace("four questions", "five questions");
    expect(five).not.toBe(application.prefill);
    expect(kindOf(five)).toBe("trivia");
    expect(screenKind(application, five)).toBe("hello");
    // One of its ideas, as picked or with more after it.
    const host = application.ideas.find((idea) => idea.label === "Event host")!;
    expect(kindOf(host.prompt)).toBe("trivia");
    expect(screenKind(application, `${host.prompt} And post a thank-you.`)).toBe("hello");
    expect(screenKind(application, host.prompt.replace("the Event Team role", "the Host role"))).toBe("hello");
    expect(kindOf(host.prompt.replace("the Event Team role", "the Host role"))).toBe("trivia");
    // A poll, with an add-on; and a screen without a prefill, its add-ons alone.
    const poll = startScreen("poll");
    expect(screenKind(poll, startWords(poll, "secret,time"))).toBe("hello");
    const chat = startScreen("ai-chat");
    const handoff = allAddOns(chat).find((addOn) => addOn.id === "handoff")!;
    expect(kindOf(handoff.sentence)).toBe("trivia");
    expect(screenKind(chat, handoff.sentence)).toBe("hello");
  });

  it("gives way to the guess once the words are your own, and is only the guess on a screen without one", () => {
    const application = startScreen("application");
    expect(screenKind(application, "Post a trivia question every morning")).toBe("trivia");
    expect(screenKind(application, application.prefill.replace("staff application", "quiz"))).toBe("trivia");
    expect(screenKind(application, `Roll dice for us.\n${application.prefill}`)).toBe("dice");
    // No kind of its own: as before, guessed from the words.
    const dnd = startScreen("dnd");
    expect(dnd.kind).toBeNull();
    expect(screenKind(dnd, dnd.prefill)).toBe("dice");
    expect(screenKind(startScreen(null), "Post a trivia question")).toBe("trivia");
    expect(screenKind(startScreen(null), "")).toBe("hello");
  });

  it("picks the name and picture suggested", () => {
    const poll = startScreen("poll");
    expect(suggestName(poll.prefill, [])).toBe("quizzy");
    expect(suggestName(poll.prefill, [], screenKind(poll, poll.prefill))).toBe("pip");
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
      // Every add-on on at once, from a link: all read, and all still fit in the box.
      const every = addOns.map((addOn) => addOn.id).join(",");
      expect(every.length, at("every add-on, in a link")).toBeLessThanOrEqual(MAX_START_ADD_LENGTH);
      expect(startAddOnIds(every), at("every add-on, in a link")).toEqual(addOns.map((addOn) => addOn.id));
      expect(addedIds(screen, startWords(screen, every)), at("all on")).toEqual(addOns.map((addOn) => addOn.id));
    }
  });

  it("suggests no name by accident: its kind's, or one it asks for on purpose", () => {
    /** Names screens ask for in their words ("Make a bot called mc"). */
    const ASKED_ON_PURPOSE = ["hotdrop", "mc", "sage"];
    for (const [slug] of screens) {
      const screen = startScreen(slug === "default" ? null : slug);
      const starts = [screen.prefill, ...screen.ideas.map((idea) => idea.prompt)].filter(Boolean);
      for (const start of starts.length ? starts : [""]) {
        for (const line of ["", ...allAddOns(screen).map((addOn) => addOn.sentence)]) {
          const words = [start, line].filter(Boolean).join("\n");
          if (!words) continue;
          const name = suggestName(words, [], screenKind(screen, words));
          expect([...KINDS[screenKind(screen, words)].names, ...ASKED_ON_PURPOSE], `${slug}: ${words}`).toContain(name);
        }
      }
    }
  });

  it("promises no pings of roles, @everyone or @here", () => {
    for (const [slug] of screens) {
      const screen = startScreen(slug === "default" ? null : slug);
      const texts = [screen.title, screen.subtitle, screen.prefill, screen.placeholder, ...screen.ideas.flatMap((idea) => [idea.label, idea.prompt]), ...allAddOns(screen).flatMap((addOn) => [addOn.label, addOn.sentence])];
      for (const text of texts) expect(text, `${slug}: ${text}`).not.toMatch(PING);
    }
  });

  /** A limit spelled out: not, never, can't and the like as whole words (curly apostrophes too); "No" as a button's name, or "no-shows", is fine. */
  const NEGATIVE = /(?<![\w-])(not|never|cannot|can't|won't|doesn't|don't|isn't|aren't|didn't|wouldn't|couldn't)(?![\w-])/i;
  const negative = (text: string) => NEGATIVE.test(text.replace(/[\u2018\u2019]/g, "'"));

  it("knows a limit spelled out when it sees one", () => {
    for (const text of ["It doesn't play music.", "It won\u2019t join.", "Never pings.", "Not in the game.", "It can't."]) expect(negative(text), text).toBe(true);
    for (const text of ["Post a poll with Yes and No buttons", "Track no-shows", "Notes and nothing else", "Knotty puzzles", "Answer only to its name"]) expect(negative(text), text).toBe(false);
  });

  it("says what the bot does, upbeat: no limits spelled out (a reassurance goes in REASSURING)", () => {
    const REASSURING: string[] = [];
    for (const [slug] of screens) {
      const screen = startScreen(slug === "default" ? null : slug);
      const texts = [screen.title, screen.subtitle, screen.prefill, screen.placeholder, screen.ideasLabel, screen.addOnsLabel, ...screen.ideas.flatMap((idea) => [idea.label, idea.prompt]), ...allAddOns(screen).flatMap((addOn) => [addOn.label, addOn.sentence])];
      for (const text of texts.filter((text) => !REASSURING.includes(text))) expect(negative(text), `${slug}: ${text}`).toBe(false);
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
