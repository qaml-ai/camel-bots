// The names a bot can't newly take (src/discord/known-names.ts): how names are compared, what matches and what
// doesn't, the fix offered and the words. Where each is enforced: tests/api.test.ts, tests/server-profile-api.test.ts,
// tests/builder-tools.test.ts, and the web app's own tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KNOWN_NAMES, knownName, knownNameFix, knownNameRefusal, nameKey } from "../src/discord/known-names.ts";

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
    "camelot", "discordia", "my-mee6", "mee6-1", "mee6-fan", "arcade", "pebble", "mochi", "quizzy", "bot", "", "   ",
    // Names that only say what a bot does are left out of the list on purpose.
    "counting", "welcomer", "server-stats", "translator", "security", "confessions", "giveaway-bot-helper",
  ]) assert.equal(knownName(name), null, name);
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

test("a known bot's fix is a number after it, cut to fit and free; Discord's and camel's own get none", () => {
  assert.equal(knownNameFix("mee6"), "mee6-1");
  assert.equal(knownNameFix("MEE6"), "MEE6-1");
  assert.equal(knownNameFix("Dank Memer"), "Dank Memer 1");
  assert.equal(knownNameFix("  Dank   Memer "), "Dank Memer 1");
  assert.equal(knownNameFix("carl-bot"), "carl-bot-1");
  assert.equal(knownNameFix("mee6", { taken: ["mee6-1", "mee6-2"] }), "mee6-3");
  assert.equal(knownNameFix("ticket-tool", { max: 12 }), "ticket-too-1");
  assert.equal(knownNameFix("dynamo"), null);
  for (const name of ["discord", "clyde", "camel", "camel-builder"]) assert.equal(knownNameFix(name), null, name);
  for (const name of ["mee6", "Dank Memer", "carl-bot", "Pokétwo", "midjourney"]) assert.equal(knownName(knownNameFix(name)!), null, name);
});

test("the refusal, in plain words, with the fix in it (or as a button)", () => {
  assert.deepEqual(knownNameRefusal("mee6", { taken: ["mee6-1"] }), {
    known: { name: "MEE6", kind: "bot" },
    fix: "mee6-2",
    text: "mee6 is a known bot. Discord doesn't allow pretending to be other bots or people. Choose another name, like mee6-2.",
    problem: "mee6 is a known bot. Discord doesn't allow pretending to be other bots or people. Choose another name.",
    why: "mee6 is a known bot. Discord doesn't allow pretending to be other bots or people.",
  });
  assert.equal(knownNameRefusal(" Discord  Staff ")?.text, "Discord Staff is one of Discord's own names. Discord doesn't allow pretending to be Discord or its staff. Choose another name.");
  assert.equal(knownNameRefusal("camel-builder")?.text, "camel-builder is camel's own name. Choose another name.");
  assert.equal(knownNameRefusal("mochi"), null);
});
