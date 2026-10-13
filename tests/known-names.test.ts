// The names a bot can't newly take (src/shared/known-names.ts): how names are compared, what matches and what
// doesn't, and the words. Where each is enforced: tests/api.test.ts, tests/server-profile-api.test.ts,
// tests/builder-tools.test.ts, and the web app's own tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { KNOWN_NAMES, knownName, knownNameRefusal, nameKey, newNameRefusal, sameName } from "../src/shared/known-names.ts";
import { nameFromWords } from "../src/api/names.ts";

test("names are compared without case, accents, spaces or punctuation", () => {
  for (const [name, key] of [
    ["Carl-bot", "carlbot"], ["carl bot", "carlbot"], ["CARL_BOT", "carlbot"], ["c.a.r.l.b.o.t", "carlbot"],
    ["Pokétwo", "poketwo"], ["ＭＥＥ６", "mee6"], ["ProBot ✨", "probot"], ["YAGPDB.xyz", "yagpdbxyz"], [".fmbot", "fmbot"],
    ["Discord Trust & Safety", "discordtrustsafety"], ["", ""], ["🦊", ""],
  ]) assert.equal(nameKey(name), key, name);
});

test("a known name matches as a whole, with or without a bot after it", () => {
  for (const [name, known, kind] of [
    ["Carl-bot", "Carl-bot", "bot"], ["carlbot", "Carl-bot", "bot"], ["carl bot", "Carl-bot", "bot"], ["carl-bot", "Carl-bot", "bot"],
    ["MEE6", "MEE6", "bot"], ["mee6-bot", "MEE6", "bot"], ["Mee6 Bot", "MEE6", "bot"], ["dyno", "Dyno", "bot"], ["DynoBot", "Dyno", "bot"],
    ["Dank Memer", "Dank Memer", "bot"], ["dank-memer", "Dank Memer", "bot"], ["poketwo", "Pokétwo", "bot"], ["Pokétwo", "Pokétwo", "bot"],
    ["midjourney", "Midjourney", "bot"], ["Midjourney Bot", "Midjourney", "bot"], ["ticket_tool", "Ticket Tool", "bot"], ["Statbot", "Statbot", "bot"],
    ["yagpdb", "YAGPDB", "bot"], ["craig", "Craig", "bot"], ["sesh", "Sesh", "bot"], ["double-counter", "Double Counter", "bot"],
    ["Discord", "Discord", "discord"], ["discord-bot", "Discord", "discord"], ["DISCORD STAFF", "Discord Staff", "discord"], ["clyde", "Clyde", "discord"],
    ["system", "System", "discord"], ["Wumpus", "Wumpus", "discord"], ["automod", "AutoMod", "discord"],
    ["camel", "camel", "camel"], ["camel-bot", "camel", "camel"], ["Camel Builder", "camel builder", "camel"], ["camel-bots", "camel bots", "camel"], ["camelAI", "camel ai", "camel"],
  ] as const) assert.deepEqual(knownName(name), { name: known, kind }, name);
});

test("never a part of a name: ordinary names that contain one pass, and so does a name without its bot", () => {
  for (const name of [
    "dynamo", "mudae-fan", "craigslist-helper", "carl", "stat", "giveaway", "green", "neko", "luna", "juniper", "captcha", "dab",
    "camelot", "discordia", "my-mee6", "mee6-fan", "arcade", "pebble", "mochi", "quizzy", "bot", "", "   ",
  ]) assert.equal(knownName(name), null, name);
});

test("popular bots with common or descriptive names stay on the list: people alter the name slightly", () => {
  // Refused as they are, written any way...
  for (const name of ["giveaway-bot", "GiveawayBot", "ticket-tool", "Ticket Tool", "tempo", "groovy", "pancake", "arcane", "craig", "apollo", "youtube", "captcha.bot"]) {
    assert.notEqual(knownName(name), null, name);
  }
  // ...and passed with a word added or changed.
  for (const name of ["giveaway-bot-helper", "giveaways", "ticket-tools", "our-ticket-tool", "tempo-fan", "groovy-tunes", "pancake-stack", "arcane-quiz"]) {
    assert.equal(knownName(name), null, name);
  }
  // Names that only say what a bot does, which nobody added to the list, pass as they are.
  for (const name of ["counting", "welcomer", "server-stats", "translator", "security", "confessions"]) assert.equal(knownName(name), null, name);
});

test("the name something has already is the same name however it's written, so it stays", () => {
  assert.equal(sameName("automod", "Automod"), true);
  assert.equal(sameName("Dyno Bot", "dyno"), false);
  assert.equal(sameName("🦊", "🦊"), false);
  assert.equal(sameName("dyno", null), false);
  assert.equal(newNameRefusal("automod", "Automod"), null);
  assert.equal(newNameRefusal("AUTO_MOD", "Automod"), null);
  assert.match(newNameRefusal("Wick", "Automod")!.text, /^Wick is already a well-known Discord bot/);
  assert.match(newNameRefusal("dyno")!.text, /^dyno is already/);
});

test("a name we make up from what a bot does is never a known one: it takes the next words instead", () => {
  assert.equal(nameFromWords("Roll dice for our tabletop game: /roll 2d6"), "roll-dice");
  assert.equal(nameFromWords("A bot that rolls dice"), "rolls-dice");
  assert.equal(nameFromWords("Giveaway bot for our server"), "giveaway-server");
  assert.equal(nameFromWords("Discord bot that gives away prizes"), "gives-away");
  assert.equal(nameFromWords("Ticket tool for support"), "tool-support");
  assert.equal(nameFromWords("Captcha bot"), "captcha");
  assert.equal(nameFromWords("camel bot"), "bot");
  assert.equal(nameFromWords("MEE6"), "bot");
  assert.equal(nameFromWords(""), "bot");
  // Whatever the words, never one a new name can't be.
  for (const known of KNOWN_NAMES) {
    for (const text of [known.name, `${known.name} bot`, `${known.name} for our server`, `The ${known.name} clone`]) {
      assert.equal(knownName(nameFromWords(text)), null, text);
    }
  }
});

test("the module has no imports: the web app's Docker stage copies only src/shared (tests/shared.test.ts)", () => {
  const source = readFileSync(new URL("../src/shared/known-names.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*(import|export\s+[^;]*\sfrom)\s/m);
  assert.doesNotMatch(source, /\bimport\s*\(|\brequire\s*\(/);
});

test("about the 100 most popular bots, and no name twice", () => {
  const bots = KNOWN_NAMES.filter(known => known.kind === "bot").length;
  assert.ok(bots >= 90 && bots <= 110, String(bots));
  const keys = KNOWN_NAMES.map(known => nameKey(known.name));
  assert.deepEqual(keys.filter((key, index) => keys.indexOf(key) !== index), []);
  // None is empty once compared, and none is matched as another's with a bot after it ("carl" and "carl-bot" both).
  assert.ok(keys.every(Boolean));
  assert.deepEqual(keys.filter(key => key.endsWith("bot") && keys.includes(key.slice(0, -3))), []);
  for (const known of KNOWN_NAMES) assert.deepEqual(knownName(known.name), known, known.name);
});

test("the refusal, in plain, neutral words, quoting the name as typed; it suggests no copy of it", () => {
  assert.deepEqual(knownNameRefusal("mee6"), {
    known: { name: "MEE6", kind: "bot" },
    text: "mee6 is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one.",
    is: "a well-known bot's name",
  });
  assert.equal(knownNameRefusal("  Dank   Memer ")?.text, "Dank Memer is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one.");
  assert.equal(knownNameRefusal("Clyde")?.text, "Clyde is a name Discord uses for itself. Pick another.");
  assert.equal(knownNameRefusal(" Discord  Staff ")?.text, "Discord Staff is a name Discord uses for itself. Pick another.");
  assert.equal(knownNameRefusal("camel-builder")?.text, "camel-builder is a name Camel uses for itself. Pick another.");
  assert.equal(knownNameRefusal("clyde")?.is, "a name Discord uses for itself");
  assert.equal(knownNameRefusal("mochi"), null);
  // Nothing in it reads as an accusation, nor offers a numbered copy.
  for (const name of ["mee6", "clyde", "camel"]) assert.doesNotMatch(knownNameRefusal(name)!.text, /pretend|imperson|-1\b| 1\b|like /i, name);
});
