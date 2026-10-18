// How a bot is in a call (src/app/voice-options.ts): ctx.voice.join's options checked, and what counts as addressed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addressNames, followUntil, joinOptions, names, transcriptionPrompt } from "../src/app/voice-options.ts";

test("join options: each checked, saying what it takes; wake words are the manifest's", () => {
  assert.deepEqual(joinOptions(undefined), {});
  assert.deepEqual(joinOptions({ voice: "coral", style: " Warm. ", bargeIn: false, pauseMs: 1200, language: "pt-BR", vocabulary: [" Canberra "], only: ["700000000000000001", "700000000000000001"], ignore: ["300000000000000077"] }),
    { voice: "coral", style: "Warm.", bargeIn: false, pauseMs: 1200, language: "pt-BR", vocabulary: ["Canberra"], only: ["700000000000000001"], ignore: ["300000000000000077"] });
  assert.throws(() => joinOptions("loud"), /options are an object/);
  assert.throws(() => joinOptions({ wakeWords: ["mochi"] }), /no option wakeWords.*manifest's `wakeWords`/);
  assert.throws(() => joinOptions({ voice: "darth" }), /voice is one of alloy/);
  assert.throws(() => joinOptions({ pauseMs: 100 }), /pauseMs is a whole number of ms from 200 to 5000/);
  assert.throws(() => joinOptions({ language: "english" }), /ISO 639-1/);
  assert.throws(() => joinOptions({ style: "x".repeat(1001) }), /1000 characters at most/);
  assert.throws(() => joinOptions({ vocabulary: Array.from({ length: 51 }, (_, i) => `w${i}`) }), /up to 50 words/);
  assert.throws(() => joinOptions({ only: ["ana"] }), /only is up to 50 member or role ids/);
  assert.throws(() => joinOptions({ bargeIn: "no" }), /bargeIn is true or false/);
});

test("addressed: the bot's name, the first word of a longer one, or a wake word, as whole words, case and accents aside", () => {
  const mochi = addressNames("Mochi Bot", ["hey chef", "Chloé"]);
  assert.deepEqual(mochi, ["mochi bot", "hey chef", "chloe", "mochi"]);
  for (const said of ["Mochi, what time is it?", "okay MOCHI.", "¿Mochi, qué hora es?", "hey, Mochi Bot", "Hey chef, a recipe", "chloe help"]) assert.ok(names(said, mochi), said);
  for (const said of ["mochis are tasty", "chef, hey", "the bot is here", "mochibot"]) assert.ok(!names(said, mochi), said);
  // A one-word name is itself; a short first word is not enough.
  assert.deepEqual(addressNames("DJ Max"), ["dj max"]);
  assert.ok(!names("dj, play", addressNames("DJ Max")));
});

test("a follow-up lasts while the answer is said, then followUpSeconds; the transcription expects the bot's names and words", () => {
  assert.equal(followUntil(140, 15, 1_000), 1_000 + 10_000 + 15_000);
  assert.equal(transcriptionPrompt("Mochi", ["mochi", "Chef"], ["Canberra", " "]), "Mochi, mochi, Chef, Canberra");
  assert.equal(transcriptionPrompt("x", [], ["y".repeat(2_000)]).length, 1_000);
});
