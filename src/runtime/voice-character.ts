import { z } from "zod";

/** Shared by manifest check/save and live test options. Provider voice catalogs stay in camelRun. */
export const VoiceCharacterSchema = z.strictObject({
  provider: z.enum(["openai", "gemini", "grok", "elevenlabs"], {
    error: "voice provider must be openai, gemini, grok or elevenlabs",
  }).optional(),
  id: z.string().trim().min(1, "voice id must not be empty").max(200),
  name: z.string().trim().min(1).max(100).optional(),
  previewUrl: z.url().max(2048).refine(value => new URL(value).protocol === "https:", "voice previewUrl must use https").optional(),
});
