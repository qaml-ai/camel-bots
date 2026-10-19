import { CamelRunError, type CamelRun } from "../app/camelrun.ts";
import type { VoiceCharacter } from "../shared/voices.ts";

/** Search returns library metadata, not proof that ElevenLabs can import a voice into the account. */
export async function validateVoice(client: Pick<CamelRun, "searchVoices">, voice?: VoiceCharacter): Promise<{ problems: { message: string }[]; warnings: string[] }> {
  if (!voice) return { problems: [], warnings: [] };
  const provider = voice.provider ?? "openai";
  // ElevenLabs only offers text search. A match cannot prove account access, and a miss can be
  // pagination or a renamed voice. camelRun resolves/imports by exact ID when starting the session.
  if (provider === "elevenlabs") return { problems: [], warnings: ["ElevenLabs voice access is checked when the call starts; save is allowed. Try a live voice test before publishing."] };
  try {
    const result = await client.searchVoices({ provider, q: voice.id, limit: 30 });
    if (result.voices.some(found => found.provider === provider && found.id === voice.id)) return { problems: [], warnings: [] };
    return { problems: [{ message: `voice ${voice.name ?? voice.id} isn't available; use search_voices and save an ID it returned with its name` }], warnings: [] };
  } catch (error) {
    if (error instanceof CamelRunError && error.code === "VOICE_SEARCH_UNAVAILABLE") {
      return { problems: [{ message: `voice ${voice.name ?? voice.id} isn't available; use search_voices` }], warnings: [] };
    }
    return { problems: [], warnings: ["Couldn't verify the voice with camelRun; save is allowed. Use search_voices before publishing."] };
  }
}
