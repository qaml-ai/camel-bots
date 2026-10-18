// How a bot is in a call (src/app/voice-options.ts): ctx.voice.join's options checked, and what counts as addressed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addressNames, followUntil, joinOptions, names, transcriptionPrompt } from "../src/app/voice-options.ts";
import { BOT_VOICES, DEFAULT_VOICE, OPENAI_VOICES, botVoice, isVoiceName, speechVoices } from "../src/shared/voices.ts";

test("join options: each checked, saying what it takes; wake words are the manifest's", () => {
  assert.deepEqual(joinOptions(undefined), {});
  assert.deepEqual(joinOptions({ voice: "coral", style: " Warm. ", bargeIn: false, pauseMs: 1200, language: "pt-BR", vocabulary: [" Canberra "], only: ["700000000000000001", "700000000000000001"], ignore: ["300000000000000077"] }),
    { voice: "coral", style: "Warm.", bargeIn: false, pauseMs: 1200, language: "pt-BR", vocabulary: ["Canberra"], only: ["700000000000000001"], ignore: ["300000000000000077"] });
  assert.throws(() => joinOptions("loud"), /options are an object/);
  assert.throws(() => joinOptions({ wakeWords: ["mochi"] }), /no option wakeWords.*manifest's `wakeWords`/);
  assert.throws(() => joinOptions({ voice: "darth" }), /voice is one of rachel, aria, .*OpenAI's/);
  assert.deepEqual(joinOptions({ voice: "george" }), { voice: "george" });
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

test("voices: one list, each an ElevenLabs voice with an OpenAI fallback; OpenAI's names still work", () => {
  assert.ok(BOT_VOICES.length >= 8 && BOT_VOICES.length <= 12);
  assert.equal(new Set(BOT_VOICES.map(voice => voice.id)).size, BOT_VOICES.length, "ids are unique");
  assert.equal(new Set(BOT_VOICES.map(voice => voice.elevenlabs)).size, BOT_VOICES.length, "each its own ElevenLabs voice");
  assert.ok(botVoice(DEFAULT_VOICE), "the default is one of them");
  for (const voice of BOT_VOICES) {
    assert.match(voice.elevenlabs, /^[A-Za-z0-9]{20}$/, voice.id);
    assert.ok(Object.hasOwn(OPENAI_VOICES, voice.openai), `${voice.id} falls back to an OpenAI voice`);
    assert.ok(!Object.hasOwn(OPENAI_VOICES, voice.id), `${voice.id} is not an OpenAI voice's name`);
    assert.ok(voice.description && voice.accent, voice.id);
  }
  // Each OpenAI voice is the fallback of the voice it stands for.
  for (const [openai, id] of Object.entries(OPENAI_VOICES)) assert.equal(botVoice(id)?.openai, openai, openai);
  assert.deepEqual(speechVoices("george"), { elevenlabs: "JBFqnCBsd6RMkjVDRZzb", openai: "fable" });
  assert.deepEqual(speechVoices("onyx"), { elevenlabs: botVoice("brian")!.elevenlabs, openai: "onyx" });
  // The default is how bots spoke before the setting: camelRun's ElevenLabs default (Rachel), OpenAI's alloy.
  assert.deepEqual(speechVoices(DEFAULT_VOICE), { elevenlabs: "21m00Tcm4TlvDq8ikWAM", openai: "alloy" });
  assert.ok(isVoiceName("aria") && isVoiceName("coral") && !isVoiceName("darth") && !isVoiceName(7));
});
