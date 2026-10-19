import { CamelRunError, type CamelRun } from "../app/camelrun.ts";
import type { VoiceCharacter } from "../shared/voices.ts";

/** Search returns library metadata, not proof that ElevenLabs can import a voice into the account. */
export async function validateVoice(client: Pick<CamelRun, "searchVoices">, voice?: VoiceCharacter): Promise<{ problems: { message: string }[]; warnings: string[] }> {
  if (!voice) return { problems: [], warnings: [] };
  const provider = voice.provider ?? "openai";
  try {
    // ElevenLabs searches names, not IDs. Fixed providers filter their native IDs.
    const result = await client.searchVoices({ provider, q: provider === "elevenlabs" ? voice.name ?? voice.id : voice.id, limit: 30 });
    if (result.voices.some(found => found.provider === provider && found.id === voice.id)) return { problems: [], warnings: [] };
    return { problems: [{ message: `voice ${voice.name ?? voice.id} isn't available; use search_voices and save an ID it returned with its name` }], warnings: [] };
  } catch (error) {
    if (error instanceof CamelRunError && error.code === "VOICE_SEARCH_UNAVAILABLE") {
      return { problems: [{ message: `voice ${voice.name ?? voice.id} isn't available; use search_voices` }], warnings: [] };
    }
    return { problems: [], warnings: ["Couldn't verify the voice with camelRun; save is allowed. Use search_voices before publishing."] };
  }
}
