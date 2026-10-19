import { z } from "zod";

/** Shared by manifest check/save and live test options. Provider voice catalogs stay in camelRun. */
export const VoiceCharacterSchema = z.strictObject({
  provider: z.enum(["openai", "gemini", "grok", "elevenlabs"], {
    error: "voice provider must be openai, gemini, grok or elevenlabs",
  }).optional(),
  id: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,100}$/, "voice id must be 1-100 letters, digits, underscores or hyphens"),
  name: z.string().trim().min(1).max(100).optional(),
  publicOwnerId: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/, "invalid voice publicOwnerId").optional(),
  previewUrl: z.url().max(2048).refine(value => new URL(value).protocol === "https:", "voice previewUrl must use https").optional(),
});
