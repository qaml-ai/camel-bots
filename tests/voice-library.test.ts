import { test } from "node:test";
import assert from "node:assert/strict";
import { CamelRun, CamelRunError, type LibraryVoice } from "../src/app/camelrun.ts";
import { validateVoice } from "../src/api/voice-library.ts";
import { VoiceCharacterSchema } from "../src/runtime/voice-character.ts";

const voice: LibraryVoice = { provider: "elevenlabs", id: "cat_voice", name: "Cat", description: "Playful", labels: {}, previewUrl: "https://example.com/cat.mp3", category: "professional", publicOwnerId: "owner" };
test("voice search uses platform credentials and encodes the camelRun contract", async () => {
  const client = new CamelRun({ url: "https://runtime.example", apiKey: "platform-fixture", fetch: async (url, init) => {
    const target = new URL(String(url));
    assert.equal(target.pathname, "/v1/voices/search");
    assert.deepEqual(Object.fromEntries(target.searchParams), { provider: "elevenlabs", q: "cat & fun", category: "professional", limit: "10" });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer platform-fixture");
    return Response.json({ voices: [voice] });
  } });
  assert.deepEqual(await client.searchVoices({ provider: "elevenlabs", q: "cat & fun", category: "professional" }), { voices: [voice] });
});
test("voice validation matches exact returned IDs and rejects retired and mismatched voices", async () => {
  const client = { searchVoices: async () => ({ voices: [voice] }) };
  assert.deepEqual(await validateVoice(client, { provider: "elevenlabs", id: voice.id, name: voice.name }), { problems: [], warnings: [] });
  for (const id of ["AZnzlk1XvdvUeBnXmlld", "cat"]) {
    const result = await validateVoice(client, { provider: "elevenlabs", id, name: "Domi" });
    assert.match(result.problems[0].message, /isn't available; use search_voices/);
  }
  for (const provider of ["grok", "openai", "gemini"] as const) {
    const result = await validateVoice({ searchVoices: async input => {
      assert.equal(input.provider, provider); assert.equal(input.q, "native");
      return { voices: [{ ...voice, provider, id: "native" }] };
    } }, { provider, id: "native" });
    assert.deepEqual(result.problems, []);
    assert.ok((await validateVoice(client, { provider, id: "invalid" })).problems.length);
  }
});
test("voice validation allows saves during lookup outages, but refuses a missing provider key", async () => {
  for (const error of [new Error("offline"), new CamelRunError(502, "search failed"), new CamelRunError(404, "not deployed")]) {
    const result = await validateVoice({ searchVoices: async () => { throw error; } }, { id: "marin" });
    assert.deepEqual(result.problems, []); assert.equal(result.warnings.length, 1);
  }
  assert.ok((await validateVoice({ searchVoices: async () => { throw new CamelRunError(400, "unavailable", "VOICE_SEARCH_UNAVAILABLE"); } }, { provider: "elevenlabs", id: "bad" })).problems.length);
  assert.deepEqual(await validateVoice({ searchVoices: async () => { throw new Error("unused"); } }), { problems: [], warnings: [] });
  assert.equal(VoiceCharacterSchema.parse({ id: voice.id, publicOwnerId: "owner" }).publicOwnerId, "owner");
});
