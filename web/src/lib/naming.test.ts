import { expect, it } from "vitest";
import { shortDescription, slugName, suggestIdentity } from "./naming";

it("names a bot from what it does, as a valid command name", () => {
  const { name, emoji, alternatives } = suggestIdentity("Roll dice for our D&D group");
  expect(emoji).toBe("🎲");
  for (const candidate of [name, ...alternatives]) expect(candidate).toMatch(/^[a-z0-9_-]{1,32}$/);
  expect(new Set([name, ...alternatives]).size).toBe(alternatives.length + 1);
  expect(suggestIdentity("something unusual").emoji).toBe("🤖");
});

it("turns typed names into what the server takes", () => {
  expect(slugName("  Mochi Bot!! ")).toBe("mochi-bot");
  expect(slugName("x".repeat(40))).toHaveLength(32);
});

it("keeps descriptions within 100 characters, at a word", () => {
  const long = "Every weekday at 9am ask the team what they are working on and collect all of the answers in a thread please";
  const short = shortDescription(long);
  expect(short.length).toBeLessThanOrEqual(100);
  expect(short.endsWith("…")).toBe(true);
  expect(long.startsWith(short.slice(0, -1))).toBe(true);
  expect(shortDescription("Short and sweet")).toBe("Short and sweet");
});
