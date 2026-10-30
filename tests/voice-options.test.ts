// How a bot is in a call (src/app/voice-options.ts): ctx.voice.join's options checked, and what counts as addressed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addressNames, joinOptions, names, transcriptionPrompt } from "../src/app/voice-options.ts";
import { joinsByItself, realtimePersona } from "../src/app/voice.ts";
import { voiceAgentConfig } from "../src/app/agents.ts";
import { removedVoiceCalls } from "../src/runtime/voice-removed.ts";
import { BOT_VOICES, DEFAULT_VOICE, OPENAI_VOICES, SAME_AS, VOICE_IDS, botVoice, callVoice, isVoiceName } from "../src/shared/voices.ts";
import { OPENAI_REALTIME_VOICES, OPENAI_SPEECH_VOICES } from "./camelrun.ts";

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

test("a realtime call's persona: who the bot is, its agent's instructions and the join's style; wake words make it answer only its names", () => {
  const persona = realtimePersona({ name: "mochi-bot", description: "A cat", instructions: "You are Mochi.", style: "Warm.", agent: "agt_1", abilities: ["search the web", "roll: Roll dice"], wakeWords: ["hey chef"] });
  assert.equal(persona.instructions, [
    "You are the voice of mochi bot, a Discord bot: A cat. You speak as mochi bot, in its character:",
    "You are Mochi.",
    "mochi bot's agent (ask_agent) is its brain and does the work behind your voice. It can:\n- search the web\n- roll: Roll dice\nAsk it whenever a request touches any of these, and for any fact you would otherwise guess.\nThese are the agent's tools, not yours: your only tools are ask_agent and stay_silent. When your character says to call or use any other tool, call ask_agent and name it in the request.",
    "How you speak: Warm.",
  ].join("\n\n"));
  assert.equal(persona.agent, "agt_1");
  assert.deepEqual(persona.names, ["mochi-bot", "hey chef"]);
  // No agent, no description, no wake words: who it is alone, and the model judges who talks to it.
  const plain = realtimePersona({ name: "Pebble", description: null, instructions: null, agent: null });
  assert.deepEqual(plain, { agent: null, instructions: "You are Pebble, a Discord bot." });
  assert.equal(realtimePersona({ name: "x", description: null, instructions: "y".repeat(9_000), agent: null }).instructions.length, 8_000);
  // A long character gives way to what the agent can do.
  const long = realtimePersona({ name: "x", description: null, instructions: "y".repeat(9_000), agent: "agt_1", abilities: ["search the web"] });
  assert.ok(long.instructions.length <= 8_000);
  assert.match(long.instructions, /- search the web\nAsk it whenever/);
  // Its only tools are said wherever there is an agent to ask, and no character or style cuts that off; with no agent, no ask_agent to name.
  const onlyTools = "your only tools are ask_agent and stay_silent";
  assert.ok(!realtimePersona({ name: "x", description: "A cat", instructions: "Call the roll tool.", style: "Warm.", agent: null }).instructions.includes(onlyTools));
  assert.ok(realtimePersona({ name: "x", description: null, instructions: "Call the roll tool.", agent: "agt_1" }).instructions.includes(onlyTools));
  const abilities = Array.from({ length: 22 }, (_, index) => `${"t".repeat(64)}${index}: ${"d".repeat(160)}`);
  const full = realtimePersona({ name: "n".repeat(32), description: "d".repeat(400), instructions: "y".repeat(9_000), style: "s".repeat(9_000), agent: "agt_1", abilities });
  assert.equal(full.instructions.length, 8_000);
  assert.ok(full.instructions.includes(`${onlyTools}. When your character says to call or use any other tool, call ask_agent and name it in the request.`));
});

test("a call's agent: the bot's first agent with web search added; a bot without agents gets one that answers for it", () => {
  const tools = [{ name: "roll", description: "Roll  dice\nfor a game", input: {} }, { name: "ban", description: "Ban a member", input: {} }];
  const voice = voiceAgentConfig({ agents: { cat: { instructions: "You are Mochi.", tools: ["roll"] }, mod: { instructions: "Moderate." } }, tools }, "mochi", "A cat");
  assert.equal(voice.name, "cat");
  assert.deepEqual(voice.config.builtins, ["web"]);
  assert.equal(voice.persona, "You are Mochi.");
  assert.deepEqual(voice.manifest.agents!.cat!.builtins, ["web"], "the manifest the agent is made from has it too");
  assert.deepEqual(voice.abilities, ["search the web and read pages (news, weather, prices, scores, anything current)", "roll: Roll dice for a game", "remember what was asked in this server's earlier calls"]);
  const plain = voiceAgentConfig({ tools }, "pebble", null);
  assert.equal(plain.name, "voice:default");
  assert.equal(plain.persona, null);
  assert.match(plain.config.instructions, /^You answer for pebble\./);
  assert.equal(plain.abilities.length, 4, "web, both tools, memory");
});

test("the voice API realtime voice removed is found in code, saying what to do instead; say is back (#440)", () => {
  assert.deepEqual(removedVoiceCalls("await ctx.voice.join(); ctx.reply('hi')"), []);
  assert.deepEqual(removedVoiceCalls("await ctx.voice.say('hi', { interrupt: true })"), []);
  const [converse, more] = removedVoiceCalls("await ctx.voice.say('hi', { interrupt: true }); speech: (e, ctx) => ctx.voice . converse(e)");
  assert.match(converse!, /^ctx\.voice\.converse was removed: .*persona/);
  assert.equal(more, undefined);
});

test("auto-join: only when the manifest says (true or the channels it names), only with listen", () => {
  assert.equal(joinsByItself({ listen: true, speak: true }, "1"), false, "bots made before auto-join keep joining by code");
  assert.equal(joinsByItself({ listen: true }, "1"), false);
  assert.equal(joinsByItself({ listen: true, speak: true, autoJoin: true }, "1"), true);
  assert.equal(joinsByItself({ listen: true, autoJoin: true }, "1"), true);
  assert.equal(joinsByItself({ listen: true, speak: true, autoJoin: false }, "1"), false);
  assert.equal(joinsByItself({ listen: true, speak: true, autoJoin: ["2"] }, "1"), false);
  assert.equal(joinsByItself({ listen: true, speak: true, autoJoin: ["2"] }, "2"), true);
  assert.equal(joinsByItself({ speak: true, autoJoin: true }, "1"), false);
});

test("the transcription expects the bot's names and words", () => {
  assert.equal(transcriptionPrompt("Mochi", ["mochi", "Chef"], ["Canberra", " "]), "Mochi, mochi, Chef, Canberra");
  assert.equal(transcriptionPrompt("x", [], ["y".repeat(2_000)]).length, 1_000);
});

test("voices: one list, each its own OpenAI realtime voice, which calls and previews speak in; old names still work", () => {
  assert.equal(BOT_VOICES.length, OPENAI_REALTIME_VOICES.length, "one for each voice the realtime model has");
  assert.equal(new Set(BOT_VOICES.map(voice => voice.id)).size, BOT_VOICES.length, "ids are unique");
  assert.equal(new Set(BOT_VOICES.map(voice => voice.openai)).size, BOT_VOICES.length, "no two sound the same in a call");
  assert.ok(botVoice(DEFAULT_VOICE), "the default is one of them");
  for (const voice of BOT_VOICES) {
    // camelRun refuses any other realtime voice (Laura's nova, Brian's onyx and George's fable were, so their calls fell back to alloy).
    assert.ok(OPENAI_REALTIME_VOICES.includes(voice.openai), `${voice.id} speaks in one of the realtime model's voices`);
    assert.ok(OPENAI_SPEECH_VOICES.includes(voice.openai), `${voice.id}'s preview is said in that voice`);
    assert.equal(callVoice(voice.id), voice.openai);
    assert.ok(!Object.hasOwn(OPENAI_VOICES, voice.id), `${voice.id} is not an OpenAI voice's name`);
    assert.ok(voice.description, voice.id);
    assert.deepEqual(Object.keys(voice).sort(), ["description", "gender", "id", "name", "openai"], "no ElevenLabs voice: its premade ones end on 2026-12-31");
  }
  // OpenAI's names: each the voice that speaks in it, or in its nearest, as camelRun maps them.
  for (const [openai, id] of Object.entries(OPENAI_VOICES)) {
    assert.ok(botVoice(id), openai);
    assert.equal(callVoice(openai), OPENAI_REALTIME_VOICES.includes(openai) ? openai : { nova: "marin", onyx: "cedar", fable: "ballad" }[openai], openai);
  }
  assert.ok(OPENAI_REALTIME_VOICES.every(openai => Object.hasOwn(OPENAI_VOICES, openai)), "every realtime voice may be named");
  assert.deepEqual([callVoice("laura"), callVoice("brian"), callVoice("george"), callVoice("nova"), callVoice("onyx"), callVoice("fable")], ["marin", "cedar", "ballad", "marin", "cedar", "ballad"]);
  // River and Daniel, offered before, spoke in Rachel's and George's voices: they are those now, and still accepted.
  assert.deepEqual(SAME_AS, { river: "rachel", daniel: "george" });
  for (const [old, now] of Object.entries(SAME_AS)) {
    assert.ok(!VOICE_IDS.includes(old), `${old} isn't offered`);
    assert.equal(botVoice(old)?.id, now);
    assert.equal(callVoice(old), callVoice(now));
    assert.ok(isVoiceName(old));
  }
  // The default is how bots spoke before the setting: OpenAI's alloy. Anything else unknown speaks in it.
  assert.equal(callVoice(DEFAULT_VOICE), "alloy");
  assert.equal(callVoice("darth"), "alloy");
  assert.ok(isVoiceName("aria") && isVoiceName("coral") && isVoiceName("marin") && !isVoiceName("darth") && !isVoiceName(7));
});


test("voice characters: check/save schema and join options accept native IDs and reject unknown providers", async () => {
  const { BotManifestSchema } = await import("../src/runtime/bundle.ts");
  for (const provider of ["openai", "gemini", "grok", "elevenlabs"] as const) {
    const character = { provider, id: "native-voice-id", name: "Cartoon Cat", publicOwnerId: "library-owner", previewUrl: "https://example.com/cat.mp3" };
    assert.deepEqual(BotManifestSchema.parse({ listen: true, speak: true, voiceCharacter: character }).voiceCharacter, character);
    assert.deepEqual(joinOptions({ voice: character }), { voice: character });
  }
  assert.deepEqual(joinOptions({ voice: { id: "marin" } }), { voice: { id: "marin" } });
  assert.equal(BotManifestSchema.safeParse({ voice: true }).success, true, "voice remains a boolean capability");
  for (const character of [{ provider: "unknown", id: "cat" }, { id: " " }, { id: "cat", previewUrl: "javascript:alert(1)" }, { id: "cat", previewUrl: "http://example.com/cat.mp3" }]) {
    assert.equal(BotManifestSchema.safeParse({ voiceCharacter: character }).success, false);
    assert.throws(() => joinOptions({ voice: character }));
  }
  assert.throws(() => joinOptions({ voice: { provider: "unknown", id: "cat" } }), /voice provider must be openai, gemini, grok or elevenlabs/);
});
