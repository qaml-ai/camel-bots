/**
 * camelRun can still advertise discontinued models. Apply these aliases only
 * when choosing text/vision models, never to usage records or transcripts.
 * Includes announced shutdowns through January 2027.
 */
const replacements = new Map<string, string>();
function replaceWith(target: string, ...names: string[]) {
  for (const name of names) replacements.set(name, target);
}

replaceWith("gpt-6-luna", "gpt-5-nano", "gpt-4.1-nano", "gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini");
replaceWith("gpt-6.1-terra", "gpt-5-mini", "gpt-5.1-codex-mini", "o4-mini", "ft-o4-mini", "computer-use-preview",
  "gpt-4o-search-preview", "gpt-4o-mini-search-preview", "babbage-002", "davinci-002", "gpt-3.5-turbo",
  "gpt-3.5-turbo-0125", "gpt-3.5-turbo-1106", "gpt-3.5-turbo-completions", "gpt-3.5-turbo-instruct");
replaceWith("gpt-6.2-sol", "gpt-5", "gpt-5-pro", "gpt-5.4-cyber", "gpt-5-chat-latest", "gpt-5.1-chat-latest",
  "gpt-5.2-chat-latest", "gpt-5.3-chat-latest", "gpt-5-codex", "gpt-5.1-codex", "gpt-5.1-codex-max", "gpt-5.2-codex",
  "gpt-4", "gpt-4-0613", "gpt-4-0314", "gpt-4-1106-preview", "gpt-4-turbo", "gpt-4-0613-completions",
  "gpt-4-completions", "gpt-4-turbo-completions", "o1", "o1-pro", "o3", "o3-mini", "o3-pro", "o3-deep-research", "o4-mini-deep-research");

replaceWith("claude-sonnet-5-6", "claude-sonnet-4-5", "claude-sonnet-4.5", "claude-sonnet-4", "claude-3-7-sonnet",
  "claude-3.7-sonnet", "claude-3-5-sonnet", "claude-3.5-sonnet", "claude-3-sonnet");
replaceWith("claude-opus-5-6", "claude-opus-4-5", "claude-opus-4.5", "claude-opus-4-1", "claude-opus-4.1",
  "claude-opus-4", "claude-3-opus", "claude-2", "claude-2.0", "claude-2.1");
replaceWith("claude-haiku-4-5-20251001", "claude-3-5-haiku", "claude-3.5-haiku", "claude-3-haiku",
  "claude-1.0", "claude-1.1", "claude-1.2", "claude-1.3", "claude-instant-1.0", "claude-instant-1.1", "claude-instant-1.2");

replaceWith("gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-flash-preview-09-2025");
replaceWith("gemini-3.1-flash-lite", "gemini-3.1-flash-lite-preview", "gemini-2.5-flash-lite-preview-09-2025",
  "gemini-2.0-flash-lite", "gemini-2.0-flash-lite-001", "gemini-2.0-flash-lite-preview", "gemini-2.0-flash-lite-preview-02-05");
replaceWith("gemini-3.6-flash", "gemini-2.0-flash", "gemini-2.0-flash-001", "gemini-2.5-flash-preview-05-20");
replaceWith("gemini-3.8-flash", "gemini-2.5-pro", "gemini-2.5-pro-preview-03-25", "gemini-2.5-pro-preview-05-06",
  "gemini-2.5-pro-preview-06-05", "gemini-2.5-computer-use-preview-10-2025");
replaceWith("gemini-3.1-pro-preview", "gemini-3-pro-preview");
replaceWith("gemini-4-carbon", "gemini-4-argon");
replaceWith("gemini-omni-1.2-flash", "gemini-omni-1.1-flash", "gemini-omni-flash-preview");
replaceWith("deepseek-v4-flash", "deepseek-chat", "deepseek-reasoner");
replaceWith("grok-4.7", "grok-vision-beta", "grok-2", "grok-2-1212", "grok-2-vision", "grok-2-vision-1212",
  "grok-3", "grok-3-fast", "grok-3-mini", "grok-3-mini-fast", "grok-code-fast-1", "grok-4", "grok-4-0709",
  "grok-4-fast", "grok-4-fast-reasoning", "grok-4-fast-non-reasoning", "grok-4-1-fast", "grok-4-1-fast-reasoning", "grok-4-1-fast-non-reasoning");

// Multimodal entries can accept image input without supporting /runs/text.
// If pinned to a text slot, use a text model from the same provider.
replaceWith("gpt-6-luna", "gpt-image-1", "gpt-image-1.5", "gpt-image-1-mini", "chatgpt-image-latest", "dall-e-2", "dall-e-3",
  "sora-2", "sora-2-pro", "gpt-realtime", "gpt-realtime-mini", "gpt-audio", "gpt-audio-mini",
  "gpt-4o-realtime", "gpt-4o-mini-realtime", "gpt-4o-audio", "gpt-4o-mini-audio", "gpt-4o-realtime-preview",
  "gpt-4o-mini-realtime-preview", "gpt-4o-audio-preview", "gpt-4o-mini-audio-preview", "tts-1", "tts-1-hd",
  "gpt-4o-mini-tts", "gpt-4o-mini-transcribe-2025-03-20");
replaceWith("gemini-3.8-flash", "gemini-3-pro-image-preview", "gemini-3.1-flash-image-preview",
  "gemini-2.5-flash-image-preview", "gemini-2.0-flash-preview-image-generation", "gemini-2.0-flash-live-001",
  "gemini-live-2.5-flash-preview", "gemini-2.5-flash-preview-tts", "gemini-2.5-pro-preview-tts", "gemini-3.1-flash-tts-preview",
  "gemini-robotics-er-1.6-preview", "gemini-robotics-er-1.5-preview", "gemini-embedding-2-preview", "text-embedding-004",
  "embedding-001", "lyria-realtime-exp", "imagen-3.0-generate-002", "imagen-4.0-fast-generate-001", "imagen-4.0-generate-001",
  "imagen-4.0-ultra-generate-001", "imagen-4.0-generate-preview-06-06", "imagen-4.0-ultra-generate-preview-06-06",
  "veo-2.0-generate-001", "veo-3.0-generate-001", "veo-3.0-fast-generate-001", "veo-3.0-fast-generate-preview",
  "veo-3.0-generate-preview", "veo-3.1-fast-generate-preview", "veo-3.1-generate-preview", "veo-3.1-lite-generate-preview");

/** Preserve the provider path and any OpenRouter variant such as :nitro. */
export function activeModel(id: string): string {
  id = id.trim();
  const start = id.lastIndexOf("/") + 1;
  const [name, ...routing] = id.slice(start).split(":");
  const slug = name.toLowerCase().replace(/-20\d\d-?\d\d-?\d\d$/, "");
  const key = /^(claude|grok)-/.test(slug) ? slug.replace(/-latest$/, "") : slug;
  let replacement = replacements.get(name.toLowerCase()) ?? replacements.get(key);
  if (replacement && id.startsWith("openrouter/anthropic/")) {
    replacement = replacement.replace(/-(\d)-(\d)(?:-\d{8})?$/, "-$1.$2");
  }
  return replacement ? id.slice(0, start) + [replacement, ...routing].join(":") : id;
}
