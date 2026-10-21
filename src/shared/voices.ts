/**
 * The voices a bot speaks in, in voice calls: one list, here, for the bot's Voice setting (app_bots.voice, the web
 * app's Settings → Voice, camel-builder's update_bot), ctx.voice.join's `voice`, and the preview.
 *
 * A call is camelRun's realtime model (OpenAI's, src/app/voice.ts), so each voice is one of that model's voices
 * (`openai`; camelRun's src/voice/realtime/openai.ts lists them), each voice here its own. The preview (Settings →
 * Voice) is said by OpenAI's text to speech in that same voice, so it sounds like the call. Nothing here is
 * ElevenLabs': its premade voices, which these names first stood for, stop working on 2026-12-31.
 *
 * Bot code may name OpenAI's voices (alloy, coral, marin…): each is taken as the voice here that speaks in it, or in
 * its nearest (nova → marin, onyx → cedar, fable → ballad, as camelRun's realtime model maps them). River and Daniel
 * were offered before and spoke in the same voice as Rachel and George: they still work, as those (`SAME_AS`).
 *
 * Rachel is the default: OpenAI's alloy, how bots spoke before the setting.
 *
 * No imports: the web app imports this file too, as `@shared/voices` (web/vite.config.ts).
 */

export interface BotVoice {
  /** What the setting and bot code name it by. */
  id: string;
  name: string;
  /** How it sounds, in a few words. */
  description: string;
  gender: "female" | "male";
  /** The OpenAI realtime voice it speaks in: in calls, and in its preview. */
  openai: string;
}

const VOICES: BotVoice[] = [
  { id: "rachel", name: "Rachel", description: "Calm and clear", gender: "female", openai: "alloy" },
  { id: "aria", name: "Aria", description: "Warm and expressive", gender: "female", openai: "coral" },
  { id: "laura", name: "Laura", description: "Upbeat and bright", gender: "female", openai: "marin" },
  { id: "alice", name: "Alice", description: "Clear and confident", gender: "female", openai: "sage" },
  { id: "lily", name: "Lily", description: "Soft, a storyteller", gender: "female", openai: "shimmer" },
  { id: "roger", name: "Roger", description: "Easygoing and casual", gender: "male", openai: "ash" },
  { id: "will", name: "Will", description: "Friendly and energetic", gender: "male", openai: "verse" },
  { id: "brian", name: "Brian", description: "Deep and steady", gender: "male", openai: "cedar" },
  { id: "george", name: "George", description: "Warm, a narrator", gender: "male", openai: "ballad" },
  { id: "charlie", name: "Charlie", description: "Natural and lively", gender: "male", openai: "echo" },
];
export const BOT_VOICES: readonly BotVoice[] = Object.freeze(VOICES.map(voice => Object.freeze(voice)));

/** A bot's voice when its owner picked none. */
export const DEFAULT_VOICE = "rachel";

/** Voices offered before that spoke in another's OpenAI voice: each is that one now (a saved setting, bot code). */
export const SAME_AS: Readonly<Record<string, string>> = Object.freeze({ river: "rachel", daniel: "george" });

/** OpenAI's voice names, as bot code may give them: each the voice here that speaks in it, or in its nearest. */
export const OPENAI_VOICES: Readonly<Record<string, string>> = Object.freeze({
  alloy: "rachel", coral: "aria", marin: "laura", nova: "laura", sage: "alice", shimmer: "lily", ash: "roger",
  verse: "will", cedar: "brian", onyx: "brian", ballad: "george", fable: "george", echo: "charlie",
});

export const VOICE_IDS: readonly string[] = Object.freeze(BOT_VOICES.map(voice => voice.id));

/** The voice by its id (River and Daniel: the one they are now), or undefined. */
export function botVoice(id: string): BotVoice | undefined {
  const same = Object.hasOwn(SAME_AS, id) ? SAME_AS[id] : id;
  return BOT_VOICES.find(voice => voice.id === same);
}

/** Whether `name` is a voice bot code may give: one of ours, or an OpenAI voice. */
export function isVoiceName(name: unknown): name is string {
  return typeof name === "string" && (botVoice(name) !== undefined || Object.hasOwn(OPENAI_VOICES, name));
}

/**
 * The OpenAI realtime voice `name` speaks in, for camelRun (a session's `realtime.voice`, a preview's `voice`): one of
 * ours by its `openai`; an OpenAI voice by the voice here it is, which is itself or its nearest. Else the default's.
 */
export function callVoice(name: string): string {
  const voice = botVoice(Object.hasOwn(OPENAI_VOICES, name) ? OPENAI_VOICES[name] : name) ?? botVoice(DEFAULT_VOICE)!;
  return voice.openai;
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
