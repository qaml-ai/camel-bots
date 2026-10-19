/**
 * The voices a bot speaks in, in voice calls: one list, here, for the bot's Voice setting (app_bots.voice, the web
 * app's Settings → Voice, camel-builder's update_bot), ctx.voice.join's and ctx.voice.say's `voice`, and the preview.
 *
 * camelRun speaks through ElevenLabs first and OpenAI when ElevenLabs fails (its AGENT_VOICE_TTS chain), so each voice
 * is an ElevenLabs voice (`elevenlabs`, its voice id: premade voices every ElevenLabs account has) and the OpenAI voice
 * nearest to it (`openai`), which the fallback speaks in. A voice session is given both (`speech.voices`).
 *
 * Bot code written before this list names OpenAI's voices (alloy, coral…): those still work. Each is taken as the voice
 * here whose fallback it is (`OPENAI_VOICES`), so ElevenLabs speaks in that one and OpenAI in the voice named.
 *
 * Rachel is the default: camelRun's ElevenLabs default voice and OpenAI's alloy, how bots spoke before the setting.
 *
 * No imports: the web app imports this file too, as `@shared/voices` (web/vite.config.ts).
 */

export interface BotVoice {
  /** What the setting and bot code name it by. */
  id: string;
  name: string;
  /** How it sounds, in a few words. */
  description: string;
  accent: string;
  gender: "female" | "male" | "neutral";
  /** Its ElevenLabs voice id. */
  elevenlabs: string;
  /** The OpenAI voice camelRun's fallback speaks in. */
  openai: string;
}

const VOICES: BotVoice[] = [
  { id: "rachel", name: "Rachel", description: "Calm and clear", accent: "American", gender: "female", elevenlabs: "21m00Tcm4TlvDq8ikWAM", openai: "alloy" },
  { id: "aria", name: "Aria", description: "Warm and expressive", accent: "American", gender: "female", elevenlabs: "9BWtsMINqrJLrRacOk9x", openai: "coral" },
  { id: "laura", name: "Laura", description: "Upbeat and bright", accent: "American", gender: "female", elevenlabs: "FGY2WhTYpPnrIDTdsKH5", openai: "nova" },
  { id: "alice", name: "Alice", description: "Clear and confident", accent: "British", gender: "female", elevenlabs: "Xb7hH8MSUJpSbSDYk0k2", openai: "sage" },
  { id: "lily", name: "Lily", description: "Soft, a storyteller", accent: "British", gender: "female", elevenlabs: "pFZP5JQG7iQjIQuC4Bku", openai: "shimmer" },
  { id: "river", name: "River", description: "Relaxed and even", accent: "American", gender: "neutral", elevenlabs: "SAz9YHcvj6GT2YYXdXww", openai: "alloy" },
  { id: "roger", name: "Roger", description: "Easygoing and casual", accent: "American", gender: "male", elevenlabs: "CwhRBWXzGAHq8TQ4Fs17", openai: "ash" },
  { id: "will", name: "Will", description: "Friendly and energetic", accent: "American", gender: "male", elevenlabs: "bIHbv24MWmeRgasZH58o", openai: "verse" },
  { id: "brian", name: "Brian", description: "Deep and steady", accent: "American", gender: "male", elevenlabs: "nPczCjzI2devNBz1zQrb", openai: "onyx" },
  { id: "george", name: "George", description: "Warm, a narrator", accent: "British", gender: "male", elevenlabs: "JBFqnCBsd6RMkjVDRZzb", openai: "fable" },
  { id: "daniel", name: "Daniel", description: "Authoritative, a newsreader", accent: "British", gender: "male", elevenlabs: "onwK4e9ZLuTAKqWW03F9", openai: "ballad" },
  { id: "charlie", name: "Charlie", description: "Natural and lively", accent: "Australian", gender: "male", elevenlabs: "IKne3meq5aSn9XLyUdCD", openai: "echo" },
];
export const BOT_VOICES: readonly BotVoice[] = Object.freeze(VOICES.map(voice => Object.freeze(voice)));

/** A bot's voice when its owner picked none. */
export const DEFAULT_VOICE = "rachel";

/** OpenAI's voice names, as bot code may still give them: each the voice here that falls back to it. */
export const OPENAI_VOICES: Readonly<Record<string, string>> = Object.freeze({
  alloy: "rachel", coral: "aria", nova: "laura", sage: "alice", shimmer: "lily", ash: "roger",
  verse: "will", onyx: "brian", fable: "george", ballad: "daniel", echo: "charlie",
});

export const VOICE_IDS: readonly string[] = Object.freeze(BOT_VOICES.map(voice => voice.id));

/** The voice by its id, or undefined. */
export function botVoice(id: string): BotVoice | undefined {
  return BOT_VOICES.find(voice => voice.id === id);
}

/** Whether `name` is a voice bot code may give: one of ours, or an OpenAI voice. */
export function isVoiceName(name: unknown): name is string {
  return typeof name === "string" && (VOICE_IDS.includes(name) || Object.hasOwn(OPENAI_VOICES, name));
}

/**
 * The voice to speak in by provider, for camelRun (a session's `speech.voices`, a speech's `voices`): one of ours as it
 * is; an OpenAI voice by the voice here that falls back to it, with OpenAI speaking the one named.
 */
export function speechVoices(name: string): { elevenlabs: string; openai: string } {
  const legacy = Object.hasOwn(OPENAI_VOICES, name);
  const voice = botVoice(legacy ? OPENAI_VOICES[name] : name) ?? botVoice(DEFAULT_VOICE)!;
  return { elevenlabs: voice.elevenlabs, openai: legacy ? name : voice.openai };
}

/** The voices, for an error or a guide: "rachel, aria, …". */
export const VOICE_LIST = VOICE_IDS.join(", ");

/** A voice's preview (POST /api/bots/:id/voice/preview): a line of `textChars` at most, `perHour` a user. */
export const VOICE_PREVIEW_LIMITS = Object.freeze({ textChars: 120, perHour: 30 });

/** What a preview says when its owner typed nothing: the bot's name as it would say it (dashes and underscores as spaces). */
export function previewLine(name: string): string {
  return `Hi, I'm ${name.replace(/[-_]+/g, " ").trim() || "your bot"}. This is how I sound in a voice call.`;
}

/** A realtime voice character. IDs are native to the provider; absent provider means OpenAI. */
export interface VoiceCharacter {
  provider?: "openai" | "gemini" | "grok" | "elevenlabs";
  id: string;
  name?: string;
  previewUrl?: string;
  publicOwnerId?: string;
}
