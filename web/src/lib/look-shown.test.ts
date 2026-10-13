import { expect, it } from "vitest";
import type { ServerIdentity } from "@/api/types";
import { lookInstead, otherLooks, otherLooksOnceSet, sharesAServer } from "./look-shown";

const server = (guildName: string, identity: string | null): ServerIdentity => ({
  guildId: guildName, guildName, identity: identity ? { id: identity, name: identity, emoji: "🎲", mine: false } : null, others: [], reason: identity ? "first" : "none",
  identityAddedAt: null, why: "", notShown: null, state: "applied", error: null, appliedAt: null, retryAt: null,
} as ServerIdentity);

it("names only the servers where another bot's look shows", () => {
  expect(otherLooks([server("Cozy Corner", "mochi"), server("Book Club", null)], "mochi")).toBeNull();
  expect(otherLooks([server("Cozy Corner", "mochi"), server("Dice Goblins", "goblin-gm")], "mochi")).toBe("Dice Goblins, where goblin-gm's look shows");
  expect(otherLooks([server("Dice Goblins", "goblin-gm"), server("Book Club", "goblin-gm")], "mochi")).toBe("Dice Goblins and Book Club, where goblin-gm's look shows");
  expect(otherLooks([server("Dice Goblins", "goblin-gm"), server("Book Club", "penny"), server("Den", "penny")], "mochi")).toBe("Dice Goblins, Book Club and Den, where other bots' looks show");
});

it("for a first look, names the servers where another bot with a look was surely added first, and only those", () => {
  const ahead = (guildName: string, name: string | null) => ({ ...server(guildName, "goblin-gm"), withLook: name ? { id: name, name } : null });
  expect(otherLooksOnceSet([ahead("Cozy Corner", null)])).toBeNull();
  // From an API before withLook: nothing.
  expect(otherLooksOnceSet([server("Dice Goblins", "goblin-gm")])).toBeNull();
  expect(otherLooksOnceSet([ahead("Dice Goblins", "goblin-gm"), ahead("Cozy Corner", null)])).toBe("Dice Goblins, where goblin-gm's look shows");
});

it("says it as a sentence of its own", () => {
  expect(lookInstead([server("Book Club", null)], "mochi")).toBeNull();
  expect(lookInstead([server("Dice Goblins", "goblin-gm")], "mochi")).toBe("Dice Goblins shows goblin-gm's look instead");
  expect(lookInstead([server("Dice Goblins", "goblin-gm"), server("Den", "penny")], "mochi")).toBe("Dice Goblins and Den show other bots' looks instead");
});

it("knows when a server has another Camel bot", () => {
  const bot = { id: "penny", name: "penny", emoji: "🪙", mine: true };
  expect(sharesAServer([])).toBe(false);
  expect(sharesAServer([server("Cozy Corner", "mochi"), server("Book Club", null)])).toBe(false);
  expect(sharesAServer([{ ...server("Book Club", null), others: [bot, { ...bot, id: "mochi" }] }])).toBe(true);
  expect(sharesAServer([{ ...server("Dice Goblins", "goblin-gm"), others: [bot] }])).toBe(true);
});
