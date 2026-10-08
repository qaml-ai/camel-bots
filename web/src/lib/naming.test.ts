import { expect, it } from "vitest";
import { followAppName, nameFromApp, shortDescription, slugName, suggestIdentity, uniqueName } from "./naming";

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

it("names a bot under its own app after the app, numbered when taken, as the server does", () => {
  const cases: Array<[string, string]> = [["Pebble", "pebble"], ["Dicey Bot", "dicey-bot"], ["Mr. Fox 🦊", "mr-fox"], ["Café Olé", "cafe-ole"], ["ナビ", "bot"], ["Camel", "camel-bot"]];
  for (const [app, name] of cases) expect(nameFromApp(app)).toBe(name);
  expect(nameFromApp("The Extraordinarily Long Bot Name Of Doom")).toBe("the-extraordinarily-long-bot-nam");
  expect(uniqueName("pebble", ["mochi"])).toBe("pebble");
  expect(uniqueName("pebble", ["pebble", "pebble-2"])).toBe("pebble-3");
  expect(uniqueName(`${"a".repeat(29)}-xy`, [`${"a".repeat(29)}-xy`])).toBe(`${"a".repeat(29)}-2`);
  // When the app is renamed: kept when made from the name, a number only while the base is someone else's.
  expect(followAppName("pebble", "Pebble", [])).toBe("pebble");
  expect(followAppName("pebble-2", "Pebble", ["pebble"])).toBe("pebble-2");
  expect(followAppName("pebble-2", "Pebble", ["mochi"])).toBe("pebble");
  expect(followAppName("pebble-2", "Rocky", ["rocky"])).toBe("rocky-2");
});

it("keeps descriptions within 100 characters, at a word", () => {
  const long = "Every weekday at 9am ask the team what they are working on and collect all of the answers in a thread please";
  const short = shortDescription(long);
  expect(short.length).toBeLessThanOrEqual(100);
  expect(short.endsWith("…")).toBe(true);
  expect(long.startsWith(short.slice(0, -1))).toBe(true);
  expect(shortDescription("Short and sweet")).toBe("Short and sweet");
});
