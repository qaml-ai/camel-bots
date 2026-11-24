import { test } from "node:test";
import assert from "node:assert/strict";
import { CamelRun, CamelRunError, type LibraryVoice } from "../src/app/camelrun.ts";
import { validateVoice } from "../src/api/voice-library.ts";
import { VoiceCharacterSchema } from "../src/runtime/voice-character.ts";

const voice: LibraryVoice = { provider: "elevenlabs", id: "cat_voice", name: "Cat", description: "Playful", labels: {}, previewUrl: "https://example.com/cat.mp3", category: "professional", publicOwnerId: "owner" };
test("voice search uses platform credentials and encodes the camelRun contract", async () => {
  const client = new CamelRun({ url: "https://runtime.example", apiKey: "platform-fixture", fetch: async (url, init) => {
    const target = new URL(String(url));
    assert.equal(target.pathname, "/v2/voices/search");
    assert.deepEqual(Object.fromEntries(target.searchParams), { provider: "elevenlabs", q: "cat & fun", category: "professional", limit: "10" });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer platform-fixture");
    return Response.json({ voices: [voice] });
  } });
  assert.deepEqual(await client.searchVoices({ provider: "elevenlabs", q: "cat & fun", category: "professional" }), { voices: [voice] });
});
test("fixed voice catalogs validate exact native IDs", async () => {
  for (const provider of ["grok", "openai", "gemini"] as const) {
    const client = { searchVoices: async (input: { provider: string; q?: string }) => {
      assert.equal(input.provider, provider);
      return { voices: input.q === "native" ? [{ ...voice, provider, id: "native" }] : [] };
    } };
    assert.deepEqual(await validateVoice(client, { provider, id: "native" }), { problems: [], warnings: [] });
    assert.match((await validateVoice(client, { provider, id: "invalid" })).problems[0].message, /isn't available; use search_voices/);
  }
});
test("ElevenLabs saves warn until camelRun can verify exact account access without starting a call", async () => {
  const client = { searchVoices: async () => { throw new Error("text search cannot verify access"); } };
  for (const id of [voice.id, "retired", "renamed", "not-in-first-page"]) {
    const result = await validateVoice(client, { provider: "elevenlabs", id, name: "Cat", publicOwnerId: "owner" });
    assert.deepEqual(result.problems, []);
    assert.match(result.warnings[0], /checked when the call starts/);
  }
});
test("voice validation allows saves during lookup outages, but refuses an unavailable fixed catalog", async () => {
  for (const error of [new Error("offline"), new CamelRunError(502, "search failed"), new CamelRunError(404, "not deployed")]) {
    const result = await validateVoice({ searchVoices: async () => { throw error; } }, { id: "marin" });
    assert.deepEqual(result.problems, []); assert.equal(result.warnings.length, 1);
  }
  assert.ok((await validateVoice({ searchVoices: async () => { throw new CamelRunError(400, "unavailable", "VOICE_SEARCH_UNAVAILABLE"); } }, { provider: "openai", id: "bad" })).problems.length);
  assert.deepEqual(await validateVoice({ searchVoices: async () => { throw new Error("unused"); } }), { problems: [], warnings: [] });
  assert.equal(VoiceCharacterSchema.parse({ id: voice.id, publicOwnerId: "owner" }).publicOwnerId, "owner");
});
