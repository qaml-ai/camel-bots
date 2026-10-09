// One name per bot (src/api/names.ts): a bot under its own Discord app takes a handle made from the app's name, unique
// among its owner's bots. The API's rules for names are in tests/api.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isNameFrom, nameFromApp, uniqueName } from "../src/api/names.ts";
import { BOT_NAME, RESERVED_NAMES } from "../src/discord/index.ts";

test("an app's name becomes a handle: accents dropped, lowercase, dashes for the rest", () => {
  for (const [app, name] of [
    ["Pebble", "pebble"],
    ["Dicey Bot", "dicey-bot"],
    ["Mr. Fox 🦊", "mr-fox"],
    ["Café Olé", "cafe-ole"],
    ["ナビ", "bot"],
    ["Camel", "camel-bot"],
    ["HELP", "help-bot"],
    ["settings", "settings-bot"],
    ["  --Quiz__Master--  ", "quiz__master"],
    ["a  -  b", "a-b"],
    ["dice_roller-2", "dice_roller-2"],
    ["🦊🦊", "bot"],
    ["Ünïcödé Ståtüs", "unicode-status"],
    // NFKD also unfolds compatibility forms: a ligature, full-width letters.
    ["ﬁsh", "fish"],
    ["Ｐｅｂｂｌｅ", "pebble"],
  ]) assert.equal(nameFromApp(app), name, app);
});

test("a handle never looks like a bot's id: an app named like one gets -bot", () => {
  assert.equal(nameFromApp("b0123456789abcdef"), "b0123456789abcdef-bot");
  assert.equal(nameFromApp("B0123456789ABCDEF"), "b0123456789abcdef-bot");
  assert.equal(nameFromApp("b0123456789abcde"), "b0123456789abcde", "one hex digit short is no id");
});

test("a handle is at most 32 characters and never ends on a dash after the cut", () => {
  assert.equal(nameFromApp("The Extraordinarily Long Bot Name Of Doom"), "the-extraordinarily-long-bot-nam");
  assert.equal(nameFromApp("abcdefghijklmnopqrstuvwxyz abcde fgh"), "abcdefghijklmnopqrstuvwxyz-abcde");
  assert.equal(nameFromApp("abcdefghijklmnopqrstuvwxyz abcd efgh"), "abcdefghijklmnopqrstuvwxyz-abcd");
  for (const app of ["The Extraordinarily Long Bot Name Of Doom", "x".repeat(40), "Camel", "ナビ", "-", "   ", "a".repeat(31) + " b"]) {
    const name = nameFromApp(app);
    assert.match(name, BOT_NAME, app);
    assert.ok(!RESERVED_NAMES.has(name), app);
    assert.doesNotMatch(name, /^[-_]|[-_]$/, app);
  }
});

test("a name the owner's other bots use is numbered, cut to fit", () => {
  assert.equal(uniqueName("pebble", []), "pebble");
  assert.equal(uniqueName("pebble", ["mochi", "pebble-2"]), "pebble");
  assert.equal(uniqueName("pebble", ["pebble"]), "pebble-2");
  assert.equal(uniqueName("pebble", ["pebble", "pebble-2", "pebble-3"]), "pebble-4");
  assert.equal(uniqueName("pebble", new Set(["pebble", "pebble-3"])), "pebble-2");
  const long = "a".repeat(32);
  assert.equal(uniqueName(long, [long]), `${"a".repeat(30)}-2`);
  const taken = [long, ...Array.from({ length: 8 }, (_, i) => `${"a".repeat(30)}-${i + 2}`)];
  assert.equal(uniqueName(long, taken), `${"a".repeat(29)}-10`);
  assert.equal(uniqueName("the-extraordinarily-long-bot-nam", ["the-extraordinarily-long-bot-nam"]), "the-extraordinarily-long-bot-n-2");
  // A cut that ends on a dash drops it, so the number never follows two.
  const dashed = `${"a".repeat(29)}-xy`;
  assert.equal(uniqueName(dashed, [dashed]), `${"a".repeat(29)}-2`);
  assert.ok(isNameFrom(`${"a".repeat(29)}-2`, dashed));
});

test("a name made from a base is the base or a number on it", () => {
  for (const name of ["pebble", "pebble-2", "pebble-17"]) assert.ok(isNameFrom(name, "pebble"), name);
  for (const name of ["pebble-1", "pebble-0", "pebble-02", "pebble2", "pebble-x", "mochi", "pebbles", "pebble-2-2", "dicey-bot"]) assert.ok(!isNameFrom(name, "pebble"), name);
  const long = "a".repeat(32);
  assert.ok(isNameFrom(`${"a".repeat(30)}-2`, long));
  assert.ok(isNameFrom(`${"a".repeat(29)}-10`, long));
  assert.ok(!isNameFrom(`${"a".repeat(30)}-10`, long));
  // A name that ends in a number is its own base too.
  assert.ok(isNameFrom("dice-2", "dice-2"));
  assert.ok(isNameFrom("dice-2-3", "dice-2"));
});
