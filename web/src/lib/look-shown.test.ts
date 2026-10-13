import { expect, it } from "vitest";
import type { ServerIdentity } from "@/api/types";
import { lookIfFirst, otherLooks } from "./look-shown";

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

it("for a bot with no look yet, says where it shows only if it was added first", () => {
  expect(lookIfFirst([server("Book Club", null)], "mochi")).toBeNull();
  expect(lookIfFirst([server("Dice Goblins", "goblin-gm")], "mochi")).toBe("in Dice Goblins, only if it was added there before goblin-gm");
  expect(lookIfFirst([server("Dice Goblins", "goblin-gm"), server("Den", "penny")], "mochi")).toBe("in Dice Goblins and Den, only if it was added there before the bot whose look shows there now");
});
